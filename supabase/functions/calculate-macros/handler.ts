// Runtime-neutral core of the calculate-macros Edge Function.
//
// index.ts wires this to Deno.serve with real dependencies; unit tests inject
// fakes. Uses only web-standard Request/Response so it runs under Deno and
// under Vitest (Node) unchanged.
//
// Response contract (structured errors, machine-readable code):
//   200 { foods, meal_total, provider, model, fallback? }
//   400 { error: { code: 'invalid_request' } }        — bad body
//   401 { error: { code: 'unauthenticated' } }        — missing/invalid JWT
//   429 { error: { code: 'rate_limited', retry_after_seconds? } } — app limit
//   502 { error: { code: 'provider_invalid_output' } }— unparseable model output
//   503 { error: { code: 'provider_unavailable' } }   — both providers failed
//   500 { error: { code: 'internal' } }               — unexpected fault
//
// Provider policy: OpenRouter first, NVIDIA fallback. Fallback is NEVER silent —
// the 200 body always names which provider/model served the answer and sets
// fallback:true when NVIDIA was used after OpenRouter failed.
//
// Log hygiene: nothing user-supplied (meal descriptions), no auth headers, no
// provider response bodies — only codes, statuses, and lengths.

export const MEAL_SLOTS = [
  'breakfast',
  'lunch',
  'dinner',
  'post_gym',
  'snack',
  'pre_workout_snack',
  'bedtime_snack',
] as const;
export type MealSlot = (typeof MEAL_SLOTS)[number];

export type MacroProviderId = 'openrouter' | 'nvidia';

export interface AIFood {
  food_name: string;
  quantity: number;
  unit: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  confidence: 'high' | 'medium' | 'low';
}

export interface RateLimitDecision {
  allowed: boolean;
  reason?: string;
  retry_after_seconds?: number;
}

export interface ProviderAttempt {
  /** Machine id for the serving stack (openrouter | nvidia). */
  provider: MacroProviderId;
  /** Exact model id sent to the provider. */
  model: string;
  response: Response;
}

export interface MacroHandlerDeps {
  /** Resolve the verified Supabase user id from the Authorization header, or null. */
  verifyUser: (authHeader: string) => Promise<string | null>;
  /**
   * Atomically record one attempt for the verified user and decide whether it
   * is within quota. Server-enforced (DB RPC) — never process memory.
   */
  consumeRateLimit: (userId: string, authHeader: string) => Promise<RateLimitDecision>;
  /** Primary provider (OpenRouter). */
  callPrimaryProvider: (description: string, mealSlot: MealSlot) => Promise<ProviderAttempt>;
  /** Photo requests go only to OpenRouter. */
  callPhotoProvider: (photo: string, mealSlot: MealSlot) => Promise<ProviderAttempt>;
  /**
   * Fallback provider (NVIDIA). Return null when the fallback key is not
   * configured so the handler can report a clear dual-failure.
   */
  callFallbackProvider: (description: string, mealSlot: MealSlot) => Promise<ProviderAttempt | null>;
  /** Sink for diagnostic logging (console.error in production). */
  log: (...parts: string[]) => void;
}

export const MAX_REQUEST_BYTES = 16_384;
const MAX_PHOTO_REQUEST_BYTES = 1_400_000;
const MAX_JPEG_BYTES = 1_000_000;
const JPEG_PREFIX = 'data:image/jpeg;base64,';

type MacroInput = { description: string } | { photo: string };

async function readBoundedBody(req: Request) {
  if (Number(req.headers.get('Content-Length')) > MAX_PHOTO_REQUEST_BYTES || !req.body) {
    throw new Error('Request is empty or too large.');
  }
  const reader = req.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_PHOTO_REQUEST_BYTES) throw new Error('Request is too large.');
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), bytes };
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function isBoundedJpeg(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(JPEG_PREFIX)) return false;
  const encoded = value.slice(JPEG_PREFIX.length);
  if (encoded.length % 4 !== 0 || encoded.length > Math.ceil(MAX_JPEG_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const bytes = atob(encoded);
  return bytes.length >= 4 && bytes.length <= MAX_JPEG_BYTES &&
    bytes.startsWith('\xff\xd8\xff') && bytes.endsWith('\xff\xd9');
}
export const MAX_DESCRIPTION_CHARS = 2_000;
export const MAX_FOODS = 25;
const MAX_FOOD_NAME_CHARS = 120;
const MAX_UNIT_CHARS = 40;
const MAX_QUANTITY = 100_000;
const MAX_CALORIES_PER_FOOD = 10_000;
const MAX_MACRO_GRAMS_PER_FOOD = 2_000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function errorResponse(status: number, code: string, message: string, extra?: Record<string, unknown>): Response {
  return jsonResponse({ error: { code, message, ...extra } }, status);
}

function asFiniteNumber(value: unknown, field: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new Error(`Model output has invalid ${field}`);
  }
  return n;
}

function asConfidence(value: unknown): AIFood['confidence'] {
  if (value === 'high' || value === 'medium' || value === 'low') return value;
  throw new Error('Model output has invalid confidence');
}

function boundedString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`Model output has invalid ${field}`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new Error(`Model output has invalid ${field}`);
  }
  return normalized;
}

function boundedNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  const n = asFiniteNumber(value, field);
  if (n < min || n > max) throw new Error(`Model output has out-of-range ${field}`);
  return n;
}

/** GLM sometimes wraps JSON in markdown fences; extract the outermost object. */
export function extractJson(content: string): string {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('No JSON object found in model output');
  }
  return content.slice(start, end + 1);
}

export function normalizeFoods(raw: unknown): AIFood[] {
  if (!Array.isArray(raw)) throw new Error('Model output missing "foods" array');
  if (raw.length === 0 || raw.length > MAX_FOODS) {
    throw new Error(`Model output must contain 1-${MAX_FOODS} foods`);
  }
  return raw.map((item) => {
    const food = (item ?? {}) as Record<string, unknown>;
    return {
      food_name: boundedString(food.food_name, 'food_name', MAX_FOOD_NAME_CHARS),
      quantity: boundedNumber(food.quantity, 'quantity', Number.EPSILON, MAX_QUANTITY),
      unit: boundedString(food.unit, 'unit', MAX_UNIT_CHARS),
      calories: Math.round(
        boundedNumber(food.calories, 'calories', 0, MAX_CALORIES_PER_FOOD),
      ),
      protein_g:
        Math.round(
          boundedNumber(food.protein_g, 'protein_g', 0, MAX_MACRO_GRAMS_PER_FOOD) * 10,
        ) / 10,
      carbs_g:
        Math.round(
          boundedNumber(food.carbs_g, 'carbs_g', 0, MAX_MACRO_GRAMS_PER_FOOD) * 10,
        ) / 10,
      fat_g:
        Math.round(
          boundedNumber(food.fat_g, 'fat_g', 0, MAX_MACRO_GRAMS_PER_FOOD) * 10,
        ) / 10,
      confidence: asConfidence(food.confidence),
    };
  });
}

export function parseProviderCompletion(providerRes: Response, allowEmpty = false): Promise<{ foods: AIFood[]; meal_total: { calories: number; protein_g: number; carbs_g: number; fat_g: number } }> {
  return providerRes.json().then((completion) => {
    const payload = completion as {
      choices?: {
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
      }[];
    };
    const message = payload.choices?.[0]?.message;
    const content =
      message?.content ||
      message?.reasoning_content ||
      message?.reasoning ||
      '';
    if (!content) throw new Error('Empty completion from model');

    const parsed = JSON.parse(extractJson(content)) as { foods?: unknown };
    const foods = allowEmpty && Array.isArray(parsed.foods) && parsed.foods.length === 0
      ? []
      : normalizeFoods(parsed.foods);

    const meal_total = foods.reduce(
      (acc, food) => ({
        calories: acc.calories + food.calories,
        protein_g: Math.round((acc.protein_g + food.protein_g) * 10) / 10,
        carbs_g: Math.round((acc.carbs_g + food.carbs_g) * 10) / 10,
        fat_g: Math.round((acc.fat_g + food.fat_g) * 10) / 10,
      }),
      { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 },
    );

    return { foods, meal_total };
  });
}

function providerFailureMessage(status: number, label: string): string {
  if (status === 401 || status === 403) {
    return `${label} rejected the API key.`;
  }
  if (status === 429) {
    return `${label} is rate-limiting requests.`;
  }
  if (status === 404) {
    return `${label} model is unavailable.`;
  }
  return `${label} returned HTTP ${status}.`;
}

async function analyzePhoto(deps: MacroHandlerDeps, photo: string, mealSlot: MealSlot) {
  let attempt: ProviderAttempt;
  try {
    attempt = await deps.callPhotoProvider(photo, mealSlot);
    if (!attempt.response.ok) throw new Error();
  } catch {
    deps.log('calculate-macros photo provider unavailable');
    return errorResponse(503, 'provider_unavailable', 'Photo analysis is unavailable. Retry or enter the meal manually.');
  }
  try {
    const parsed = await parseProviderCompletion(attempt.response, true);
    if (parsed.foods.length === 0) {
      return errorResponse(422, 'no_food_detected', 'No food was detected. Try a clearer photo or enter the meal manually.');
    }
    return jsonResponse({ ...parsed, provider: attempt.provider, model: attempt.model, fallback: false });
  } catch {
    deps.log('calculate-macros photo output unparseable');
    return errorResponse(502, 'provider_invalid_output', 'The photo estimate could not be read. Retry or enter the meal manually.');
  }
}

export function createMacroHandler(deps: MacroHandlerDeps) {
  return async function handle(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') {
      return new Response('ok', { headers: corsHeaders });
    }
    if (req.method !== 'POST') {
      return errorResponse(405, 'method_not_allowed', 'Method not allowed');
    }

    try {
      // 1. Authentication — before any body parsing or provider work.
      const authHeader = req.headers.get('Authorization');
      if (!authHeader) {
        return errorResponse(401, 'unauthenticated', 'A signed-in user is required.');
      }
      let userId: string | null = null;
      try {
        userId = await deps.verifyUser(authHeader);
      } catch {
        userId = null;
      }
      if (!userId) {
        return errorResponse(401, 'unauthenticated', 'A signed-in user is required.');
      }

      // 2. Validation. The user identity is NEVER read from the body.
      let input: MacroInput;
      let mealSlot: MealSlot;
      try {
        const { text, bytes } = await readBoundedBody(req);
        const body = JSON.parse(text) as { description?: unknown; meal_slot?: unknown; photo?: unknown };
        mealSlot = body.meal_slot as MealSlot;
        if (!MEAL_SLOTS.includes(mealSlot)) {
          return errorResponse(400, 'invalid_request', 'Meal slot is invalid.');
        }
        if (Object.hasOwn(body, 'photo')) {
          if (Object.hasOwn(body, 'description') || !isBoundedJpeg(body.photo)) {
            return errorResponse(400, 'invalid_request', 'Choose one valid meal photo and try again.');
          }
          input = { photo: body.photo };
        } else {
          if (bytes > MAX_REQUEST_BYTES || Number(req.headers.get('Content-Length')) > MAX_REQUEST_BYTES ||
              typeof body.description !== 'string' || !body.description.trim() ||
              body.description.trim().length > MAX_DESCRIPTION_CHARS) {
            return errorResponse(400, 'invalid_request', `Enter a description of up to ${MAX_DESCRIPTION_CHARS} characters.`);
          }
          input = { description: body.description.trim() };
        }
      } catch {
        // JSON parse errors in some runtimes include excerpts of the photo or description.
        return errorResponse(400, 'invalid_request', 'Request is invalid or too large.');
      }

      // 3. Server-enforced per-user quota (counts attempts, success or not).
      const decision = await deps.consumeRateLimit(userId, authHeader);
      if (!decision.allowed) {
        deps.log(`calculate-macros rate limited (${decision.reason ?? 'quota'})`);
        return errorResponse(
          429,
          'rate_limited',
          'You have reached the AI calculation limit. Try again later or enter macros manually.',
          decision.retry_after_seconds !== undefined
            ? { retry_after_seconds: decision.retry_after_seconds }
            : undefined,
        );
      }

      if ('photo' in input) return analyzePhoto(deps, input.photo, mealSlot);
      const { description } = input;

      // 4. OpenRouter first for text requests.
      let primary: ProviderAttempt | null = null;
      let primaryError = 'OpenRouter was unreachable.';
      try {
        primary = await deps.callPrimaryProvider(description, mealSlot);
        if (!primary.response.ok && (primary.response.status === 429 || primary.response.status >= 500)) {
          deps.log(`calculate-macros openrouter transient status=${primary.response.status}; retrying once`);
          await new Promise((r) => setTimeout(r, 800));
          primary = await deps.callPrimaryProvider(description, mealSlot);
        }
        if (primary.response.ok) {
          try {
            const parsed = await parseProviderCompletion(primary.response);
            return jsonResponse({
              ...parsed,
              provider: primary.provider,
              model: primary.model,
              fallback: false,
            });
          } catch {
            deps.log('calculate-macros openrouter output unparseable; trying nvidia fallback');
            primaryError = 'OpenRouter returned unparseable output.';
          }
        } else {
          deps.log(`calculate-macros openrouter error status=${primary.response.status}`);
          primaryError = providerFailureMessage(primary.response.status, 'OpenRouter');
        }
      } catch {
        deps.log('calculate-macros openrouter network failure; trying nvidia fallback');
        primaryError = 'OpenRouter was unreachable.';
      }

      // 5. NVIDIA fallback — always announced in the success body.
      let fallback: ProviderAttempt | null = null;
      try {
        fallback = await deps.callFallbackProvider(description, mealSlot);
      } catch {
        deps.log('calculate-macros nvidia network failure');
        fallback = null;
      }

      if (!fallback) {
        return errorResponse(
          503,
          'provider_unavailable',
          `${primaryError} NVIDIA fallback is not configured (set NVIDIA_API_KEY). Enter macros manually.`,
        );
      }

      if (!fallback.response.ok) {
        deps.log(`calculate-macros nvidia error status=${fallback.response.status}`);
        const fallbackError = providerFailureMessage(fallback.response.status, 'NVIDIA');
        return errorResponse(
          503,
          'provider_unavailable',
          `${primaryError} ${fallbackError} Enter macros manually.`,
        );
      }

      try {
        const parsed = await parseProviderCompletion(fallback.response);
        return jsonResponse({
          ...parsed,
          provider: fallback.provider,
          model: fallback.model,
          fallback: true,
          fallback_reason: primaryError,
        });
      } catch {
        deps.log('calculate-macros nvidia output unparseable');
        return errorResponse(
          502,
          'provider_invalid_output',
          `${primaryError} NVIDIA also returned unreadable output. Enter macros manually.`,
        );
      }
    } catch {
      deps.log('calculate-macros unexpected fault');
      return errorResponse(500, 'internal', 'Unexpected error.');
    }
  };
}

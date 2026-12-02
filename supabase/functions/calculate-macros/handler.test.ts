import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMacroHandler,
  MAX_DESCRIPTION_CHARS,
  MAX_FOODS,
  MAX_REQUEST_BYTES,
  normalizeFoods,
  type MacroHandlerDeps,
  type ProviderAttempt,
} from './handler';

/**
 * Unit tests for the calculate-macros Edge Function core. The handler is
 * dependency-injected so these tests cover auth rejection, rate limiting,
 * OpenRouter→NVIDIA fallback (never silent), provider failure mapping, and
 * log hygiene without Deno or network access.
 */

const DESCRIPTION = 'grilled chicken breast with rice and a secret sauce';

function providerOk(content: unknown): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }),
    { status: 200 },
  );
}

const SAMPLE_FOODS = {
  foods: [
    {
      food_name: 'Chicken breast',
      quantity: 1,
      unit: 'breast',
      calories: 165,
      protein_g: 31,
      carbs_g: 0,
      fat_g: 3.6,
      confidence: 'high',
    },
  ],
  meal_total: { calories: 165, protein_g: 31, carbs_g: 0, fat_g: 3.6 },
};

function openrouterOk(): ProviderAttempt {
  return { provider: 'openrouter', model: 'openai/gpt-4o-mini', response: providerOk(SAMPLE_FOODS) };
}

function nvidiaOk(): ProviderAttempt {
  return { provider: 'nvidia', model: 'z-ai/glm-5.2', response: providerOk(SAMPLE_FOODS) };
}

function makeDeps(overrides: Partial<MacroHandlerDeps> = {}): MacroHandlerDeps {
  return {
    verifyUser: vi.fn().mockResolvedValue('user-1'),
    consumeRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    callPrimaryProvider: vi.fn().mockResolvedValue(openrouterOk()),
    callPhotoProvider: vi.fn().mockResolvedValue(openrouterOk()),
    callFallbackProvider: vi.fn().mockResolvedValue(nvidiaOk()),
    log: vi.fn(),
    ...overrides,
  };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/calculate-macros', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

import { requestPhotoEstimate } from './photo-provider.ts';

it('uses inline photo input and retention-restricted OpenRouter routing', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  const photo = 'data:image/jpeg;base64,/9j/2Q==';
  await requestPhotoEstimate(photo, 'lunch', 'test-key', fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, options] = fetcher.mock.calls[0];
  expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(options?.redirect).toBe('error');
  const body = JSON.parse(String(options?.body));
  expect(body.model).toBe('openai/gpt-4o-mini');
  expect(body.provider).toMatchObject({ zdr: true, data_collection: 'deny' });
  expect(body.messages[1].content).toEqual([
    { type: 'text', text: expect.stringContaining('lunch') },
    { type: 'image_url', image_url: { url: photo } },
  ]);
});

const VALID_BODY = { description: DESCRIPTION, meal_slot: 'lunch' };
const AUTH = { Authorization: 'Bearer some-user-jwt' };

describe('calculate-macros handler', () => {
  let deps: MacroHandlerDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  // Minimal JPEG markers for request routing tests; the provider is not called over the network.
  const photo = 'data:image/jpeg;base64,/9j/2Q==';
  const photoBody = { photo, meal_slot: 'lunch' };

  it('sends a photo without a description only to the authorized photo provider', async () => {
    const response = await createMacroHandler(deps)(post(photoBody, AUTH));
    expect(response.status).toBe(200);
    expect((await response.json()).meal_total).toEqual(SAMPLE_FOODS.meal_total);
    expect(deps.consumeRateLimit).toHaveBeenCalledExactlyOnceWith('user-1', AUTH.Authorization);
    expect(deps.callPhotoProvider).toHaveBeenCalledExactlyOnceWith(photo, 'lunch');
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
    expect(deps.callFallbackProvider).not.toHaveBeenCalled();
    expect(deps.log).not.toHaveBeenCalled();
  });

  it.each([
    { photo: 'https://example.test/plate.jpg' },
    { photo: 'data:image/jpeg;base64,dGVzdA==' },
    { photo: 'data:image/jpeg;base64,/9j/2Q==\n' },
    { photo, description: 'side dish' },
    { photo, padding: 'A'.repeat(1_500_000) },
  ])('rejects invalid or oversized photo input before quota and provider calls', async (overrides) => {
    const response = await createMacroHandler(deps)(post({ ...photoBody, ...overrides }, AUTH));
    expect(response.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
    expect(deps.callPhotoProvider).not.toHaveBeenCalled();
  });

  it('requires a signed-in user before forwarding photos', async () => {
    expect((await createMacroHandler(deps)(post(photoBody))).status).toBe(401);
    expect(deps.callPhotoProvider).not.toHaveBeenCalled();
  });

  it('uses the same per-user limit for photos without forwarding denied requests', async () => {
    deps = makeDeps({ consumeRateLimit: vi.fn().mockResolvedValue({ allowed: false }) });
    expect((await createMacroHandler(deps)(post(photoBody, AUTH))).status).toBe(429);
    expect(deps.callPhotoProvider).not.toHaveBeenCalled();
  });

  it('does not retry or send photos to the text fallback when the provider is unavailable', async () => {
    deps = makeDeps({ callPhotoProvider: vi.fn().mockRejectedValue(new Error(photo)) });
    const response = await createMacroHandler(deps)(post(photoBody, AUTH));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(photo);
    expect(JSON.stringify(vi.mocked(deps.log).mock.calls)).not.toContain(photo);
    expect(deps.callPhotoProvider).toHaveBeenCalledTimes(1);
    expect(deps.callFallbackProvider).not.toHaveBeenCalled();
  });

  it('does not offer a meal to save when the AI sees no food', async () => {
    deps = makeDeps({ callPhotoProvider: vi.fn().mockResolvedValue({
      ...openrouterOk(), response: providerOk({ foods: [] }),
    }) });
    const response = await createMacroHandler(deps)(post(photoBody, AUTH));
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe('no_food_detected');
    expect(deps.callFallbackProvider).not.toHaveBeenCalled();
  });

  it('rejects requests without an Authorization header with 401 before touching the provider', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('unauthenticated');
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('rejects an invalid/expired JWT with 401 before touching the provider', async () => {
    deps = makeDeps({ verifyUser: vi.fn().mockResolvedValue(null) });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(401);
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
  });

  it('never trusts a user id in the request JSON — identity comes from the verified JWT only', async () => {
    const handler = createMacroHandler(deps);
    await handler(post({ ...VALID_BODY, user_id: 'attacker-uuid' }, AUTH));
    expect(deps.consumeRateLimit).toHaveBeenCalledTimes(1);
    const [rateArg] = (deps.consumeRateLimit as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(rateArg).not.toBe('attacker-uuid');
  });

  it('returns 429 with a structured code when the per-user limit is exhausted', async () => {
    deps = makeDeps({
      consumeRateLimit: vi.fn().mockResolvedValue({
        allowed: false,
        reason: 'hour',
        retry_after_seconds: 1800,
      }),
    });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.code).toBe('rate_limited');
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
  });

  it('returns OpenRouter success without calling the fallback and sets fallback:false', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.provider).toBe('openrouter');
    expect(body.model).toBe('openai/gpt-4o-mini');
    expect(body.fallback).toBe(false);
    expect(body.foods).toHaveLength(1);
    expect(deps.callFallbackProvider).not.toHaveBeenCalled();
  });

  it('falls back to NVIDIA on OpenRouter 429 and announces fallback:true (never silent)', async () => {
    deps = makeDeps({
      callPrimaryProvider: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        response: new Response('rate limited', { status: 429 }),
      }),
    });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fallback).toBe(true);
    expect(body.provider).toBe('nvidia');
    expect(body.model).toBe('z-ai/glm-5.2');
    expect(body.fallback_reason).toMatch(/rate-limiting|OpenRouter/i);
    expect(deps.callFallbackProvider).toHaveBeenCalledTimes(1);
    // NVIDIA gets one initial attempt + one retry on transient 429.
    expect(deps.callPrimaryProvider).toHaveBeenCalledTimes(2);
  });

  it('falls back to NVIDIA when OpenRouter output is unparseable', async () => {
    deps = makeDeps({
      callPrimaryProvider: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        response: providerOk('this is not the JSON you are looking for'),
      }),
    });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fallback).toBe(true);
    expect(body.provider).toBe('nvidia');
  });

  it('returns 503 when OpenRouter fails and NVIDIA is not configured', async () => {
    deps = makeDeps({
      callPrimaryProvider: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        response: new Response('rate limited', { status: 429 }),
      }),
      callFallbackProvider: vi.fn().mockResolvedValue(null),
    });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('provider_unavailable');
    expect(body.error.message).toMatch(/NVIDIA|not configured/i);
  });

  it('returns 503 when both providers fail', async () => {
    deps = makeDeps({
      callPrimaryProvider: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        response: new Response('down', { status: 503 }),
      }),
      callFallbackProvider: vi.fn().mockResolvedValue({
        provider: 'nvidia',
        model: 'z-ai/glm-5.2',
        response: new Response('down', { status: 503 }),
      }),
    });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('provider_unavailable');
    expect(body.error.message).toMatch(/NVIDIA/i);
  });

  it('accepts authenticated pre_workout_snack and bedtime_snack slots', async () => {
    const handler = createMacroHandler(deps);
    for (const meal_slot of ['pre_workout_snack', 'bedtime_snack'] as const) {
      const res = await handler(post({ description: DESCRIPTION, meal_slot }, AUTH));
      expect(res.status).toBe(200);
      expect(deps.callPrimaryProvider).toHaveBeenCalledWith(DESCRIPTION, meal_slot);
    }
  });

  it('still rejects an unknown slot with 400 before rate limiting or provider access', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post({ description: DESCRIPTION, meal_slot: 'brunch' }, AUTH));
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
  });

  it('rejects oversized descriptions before rate limiting or provider access', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(
      post({ description: 'x'.repeat(MAX_DESCRIPTION_CHARS + 1), meal_slot: 'lunch' }, AUTH),
    );
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
    expect(deps.callPrimaryProvider).not.toHaveBeenCalled();
  });

  it('rejects non-string descriptions before rate limiting', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post({ description: { text: DESCRIPTION }, meal_slot: 'lunch' }, AUTH));
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('rejects request bodies over the byte limit before rate limiting', async () => {
    const handler = createMacroHandler(deps);
    const req = post(VALID_BODY, { ...AUTH, 'Content-Length': String(MAX_REQUEST_BYTES + 1) });
    const res = await handler(req);
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('rejects excessive or unsafe provider foods instead of coercing them', () => {
    expect(() => normalizeFoods(Array.from({ length: MAX_FOODS + 1 }, () => SAMPLE_FOODS.foods[0])))
      .toThrow(/1-25 foods/);
    expect(() => normalizeFoods([{ ...SAMPLE_FOODS.foods[0], calories: -1 }])).toThrow(
      /out-of-range calories/,
    );
    expect(() => normalizeFoods([{ ...SAMPLE_FOODS.foods[0], food_name: 'x'.repeat(121) }]))
      .toThrow(/invalid food_name/);
  });

  it('never logs the meal description, auth header, or provider body', async () => {
    deps = makeDeps({
      callPrimaryProvider: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        response: new Response('provider secret sauce diagnostics', { status: 500 }),
      }),
      callFallbackProvider: vi.fn().mockResolvedValue({
        provider: 'nvidia',
        model: 'z-ai/glm-5.2',
        response: new Response('also secret', { status: 500 }),
      }),
    });
    const handler = createMacroHandler(deps);
    await handler(post(VALID_BODY, AUTH));
    const logs = (deps.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(logs).not.toMatch(/secret sauce|also secret|Bearer|grilled chicken/i);
  });
});

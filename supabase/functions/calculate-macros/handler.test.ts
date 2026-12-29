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
 * retries, provider failure mapping, and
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

function deepinfraOk(): ProviderAttempt {
  return { provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', response: providerOk(SAMPLE_FOODS) };
}

function makeDeps(overrides: Partial<MacroHandlerDeps> = {}): MacroHandlerDeps {
  return {
    verifyUser: vi.fn().mockResolvedValue('user-1'),
    consumeRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    // A new response each time: a body can be read only once.
    callTextProvider: vi.fn(async () => deepinfraOk()),
    callPhotoProvider: vi.fn(async () => deepinfraOk()),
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

import handlerSource from './handler.ts?raw';
import indexSource from './index.ts?raw';
import { requestPhotoEstimate, requestTextEstimate } from './deepinfra.ts';
import deepinfraSource from './deepinfra.ts?raw';

it('sends the photo inline to DeepInfra with thinking off', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  const photo = 'data:image/jpeg;base64,/9j/2Q==';
  await requestPhotoEstimate(photo, 'lunch', 'test-key', fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, options] = fetcher.mock.calls[0];
  expect(url).toBe('https://api.deepinfra.com/v1/openai/chat/completions');
  expect(options?.redirect).toBe('error');
  const body = JSON.parse(String(options?.body));
  expect(body.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash-1214');
  // Thinking counts against max_tokens, so photo answers get cut off when it is on.
  expect(body.reasoning_effort).toBe('none');
  expect(body.messages[1].content).toEqual([
    { type: 'text', text: expect.stringContaining('lunch') },
    { type: 'image_url', image_url: { url: photo } },
  ]);
});

it('sends typed meals with the same address, settings and time limit as photos', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
  await requestPhotoEstimate('data:image/jpeg;base64,/9j/2Q==', 'lunch', 'test-key', fetcher);
  await requestTextEstimate(DESCRIPTION, 'dinner', 'test-key', fetcher);
  const [photoCall, textCall] = fetcher.mock.calls;
  const body = JSON.parse(String(textCall[1]?.body));
  expect(textCall[0]).toBe('https://api.deepinfra.com/v1/openai/chat/completions');
  expect(textCall[1]?.redirect).toBe('error');
  expect(textCall[1]?.signal).toBeInstanceOf(AbortSignal);
  expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
  const settings = { model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', reasoning_effort: 'none', temperature: 0.1, max_tokens: 2048, stream: false, response_format: { type: 'json_object' } };
  expect(body).toEqual({ ...settings, messages: expect.any(Array) });
  expect(JSON.parse(String(photoCall[1]?.body))).toEqual({ ...settings, messages: expect.any(Array) });
  expect(body.messages[1]).toEqual({ role: 'user', content: `Meal slot: dinner\nMeal description: ${DESCRIPTION}` });
  expect(body.messages[0].content).toMatch(/USDA/);
  timeout.mockRestore();
});

it('passes on the status and the whole reply', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{"ok":true}', { status: 203 }));
  const { response } = await requestTextEstimate(DESCRIPTION, 'lunch', 'test-key', fetcher);
  expect(response.status).toBe(203);
  expect(await response.json()).toEqual({ ok: true });
});

it('reports a busy AI by its status, even when the rest of that reply never arrives', async () => {
  const cancel = vi.fn();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({ cancel }), { status: 503 }));
  const { response } = await requestTextEstimate(DESCRIPTION, 'lunch', 'test-key', fetcher);
  expect(response.status).toBe(503);
  expect(cancel).toHaveBeenCalledOnce();
}, 1_000);

it('fails the request when the reply stops halfway', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({
    start: (stream) => stream.enqueue(new TextEncoder().encode('{"choices":')),
    pull: (stream) => stream.error(new DOMException('timed out', 'TimeoutError')),
  })));
  await expect(requestTextEstimate(DESCRIPTION, 'lunch', 'test-key', fetcher)).rejects.toThrow('timed out');
  await expect(requestPhotoEstimate('data:image/jpeg;base64,/9j/2Q==', 'lunch', 'test-key', fetcher)).rejects.toThrow('timed out');
});

it('does not send a request without an API key', async () => {
  const fetcher = vi.fn<typeof fetch>();
  await expect(requestTextEstimate(DESCRIPTION, 'lunch', '', fetcher)).rejects.toThrow(/not configured/);
  expect(fetcher).not.toHaveBeenCalled();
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
    expect(deps.callTextProvider).not.toHaveBeenCalled();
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

  it('does not retry or send photos as text when the provider is unavailable', async () => {
    deps = makeDeps({ callPhotoProvider: vi.fn().mockRejectedValue(new Error(photo)) });
    const response = await createMacroHandler(deps)(post(photoBody, AUTH));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(photo);
    expect(JSON.stringify(vi.mocked(deps.log).mock.calls)).not.toContain(photo);
    expect(deps.callPhotoProvider).toHaveBeenCalledTimes(1);
  });

  it('does not offer a meal to save when the AI sees no food', async () => {
    deps = makeDeps({ callPhotoProvider: vi.fn().mockResolvedValue({
      ...deepinfraOk(), response: providerOk({ foods: [] }),
    }) });
    const response = await createMacroHandler(deps)(post(photoBody, AUTH));
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe('no_food_detected');
  });

  it('rejects requests without an Authorization header with 401 before touching the provider', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('unauthenticated');
    expect(deps.callTextProvider).not.toHaveBeenCalled();
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('rejects an invalid/expired JWT with 401 before touching the provider', async () => {
    deps = makeDeps({ verifyUser: vi.fn().mockResolvedValue(null) });
    const handler = createMacroHandler(deps);
    const res = await handler(post(VALID_BODY, AUTH));
    expect(res.status).toBe(401);
    expect(deps.callTextProvider).not.toHaveBeenCalled();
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
    expect(deps.callTextProvider).not.toHaveBeenCalled();
  });

  const reply = (response: Response): ProviderAttempt => ({ provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', response });

  it('returns a typed estimate from one request', async () => {
    const res = await createMacroHandler(deps)(post(VALID_BODY, AUTH));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', meal_total: SAMPLE_FOODS.meal_total });
    expect(deps.callTextProvider).toHaveBeenCalledExactlyOnceWith(DESCRIPTION, 'lunch');
    expect(deps.callPhotoProvider).not.toHaveBeenCalled();
  });

  it.each([429, 500, 503])('tries a typed meal once more after a %i', async (status) => {
    deps.callTextProvider = vi.fn()
      .mockResolvedValueOnce(reply(new Response('busy', { status })))
      .mockResolvedValueOnce(deepinfraOk());
    const res = await createMacroHandler(deps)(post(VALID_BODY, AUTH));
    expect(res.status).toBe(200);
    expect(deps.callTextProvider).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['stays down', () => Promise.resolve(reply(new Response('down', { status: 503 }))), 2],
    ['refuses the request', () => Promise.resolve(reply(new Response('no', { status: 404 }))), 1],
    ['cannot be reached or takes too long', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), 1],
  ])('asks the user to retry or type the macros when the AI %s', async (_case, call, calls) => {
    deps.callTextProvider = vi.fn(call);
    const res = await createMacroHandler(deps)(post(VALID_BODY, AUTH));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toEqual({
      code: 'provider_unavailable',
      message: 'AI estimates are unavailable right now. Retry or enter the meal manually.',
    });
    expect(deps.callTextProvider).toHaveBeenCalledTimes(calls);
  });

  it('reports an estimate it cannot read', async () => {
    deps.callTextProvider = vi.fn().mockResolvedValue(reply(providerOk('this is not the JSON you are looking for')));
    const res = await createMacroHandler(deps)(post(VALID_BODY, AUTH));
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('provider_invalid_output');
  });

  it('knows only one AI service', () => {
    const source = indexSource + handlerSource + deepinfraSource;
    expect(source.match(/https:\/\/[^/'"]+/g)).toEqual(['https://api.deepinfra.com']);
    expect(source).not.toMatch(/nvidia|openrouter/i);
  });

  it('accepts authenticated pre_workout_snack and bedtime_snack slots', async () => {
    const handler = createMacroHandler(deps);
    for (const meal_slot of ['pre_workout_snack', 'bedtime_snack'] as const) {
      const res = await handler(post({ description: DESCRIPTION, meal_slot }, AUTH));
      expect(res.status).toBe(200);
      expect(deps.callTextProvider).toHaveBeenCalledWith(DESCRIPTION, meal_slot);
    }
  });

  it('still rejects an unknown slot with 400 before rate limiting or provider access', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(post({ description: DESCRIPTION, meal_slot: 'brunch' }, AUTH));
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
    expect(deps.callTextProvider).not.toHaveBeenCalled();
  });

  it('rejects oversized descriptions before rate limiting or provider access', async () => {
    const handler = createMacroHandler(deps);
    const res = await handler(
      post({ description: 'x'.repeat(MAX_DESCRIPTION_CHARS + 1), meal_slot: 'lunch' }, AUTH),
    );
    expect(res.status).toBe(400);
    expect(deps.consumeRateLimit).not.toHaveBeenCalled();
    expect(deps.callTextProvider).not.toHaveBeenCalled();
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
      callTextProvider: vi.fn().mockResolvedValue({
        provider: 'deepinfra',
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
        response: new Response('provider secret sauce diagnostics', { status: 500 }),
      }),
    });
    const handler = createMacroHandler(deps);
    await handler(post(VALID_BODY, AUTH));
    const logs = (deps.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(logs).not.toMatch(/secret sauce|also secret|Bearer|grilled chicken/i);
  });
});

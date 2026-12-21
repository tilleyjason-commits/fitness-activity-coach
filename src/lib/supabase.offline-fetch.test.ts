import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgrestClient } from '@supabase/postgrest-js';
import { offlineAwareFetch } from '~/lib/supabase';

/**
 * The global fetch wrapper the Supabase client uses. Page tests mock db.ts and
 * never reach it, so its contract is pinned here: REST reads fail fast with an
 * AbortError while the browser reports offline (PostgREST does not retry an
 * AbortError), and everything else passes straight through.
 */

const BASE = 'https://project.supabase.co';
const fetchMock = vi.fn<typeof fetch>();

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response('[]', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window.navigator as unknown as { onLine?: boolean }).onLine;
});

describe('offlineAwareFetch (global Supabase fetch wrapper)', () => {
  it.each(['GET', 'HEAD'])('fails a %s /rest/v1 read fast with an AbortError when offline', async (method) => {
    setOnline(false);
    const result = offlineAwareFetch(`${BASE}/rest/v1/daily_logs?select=*`, { method });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a read with no method (and a Request object) as GET', async () => {
    setOnline(false);
    await expect(offlineAwareFetch(`${BASE}/rest/v1/meal_logs`)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(
      offlineAwareFetch(new Request(`${BASE}/rest/v1/meal_logs`)),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      offlineAwareFetch(new URL(`${BASE}/rest/v1/meal_logs`), { method: 'get' }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['POST RPC', `${BASE}/rest/v1/rpc/save_meal`, 'POST'],
    ['POST table write', `${BASE}/rest/v1/daily_logs`, 'POST'],
    ['PATCH table write', `${BASE}/rest/v1/daily_logs?id=eq.1`, 'PATCH'],
    ['auth', `${BASE}/auth/v1/user`, 'GET'],
    ['auth token refresh', `${BASE}/auth/v1/token?grant_type=refresh_token`, 'POST'],
    ['edge functions', `${BASE}/functions/v1/calculate-macros`, 'POST'],
    ['storage read', `${BASE}/storage/v1/object/progress-photos/a.jpg`, 'GET'],
  ])('passes %s through untouched when offline', async (_label, url, method) => {
    setOnline(false);
    const init = { method, body: method === 'GET' ? undefined : '{}' };
    await offlineAwareFetch(url, init);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(url, init);
  });

  it('leaves online REST reads untouched', async () => {
    setOnline(true);
    const init = { method: 'GET', headers: { apikey: 'synthetic' } };
    const response = await offlineAwareFetch(`${BASE}/rest/v1/daily_logs`, init);
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/rest/v1/daily_logs`, init);
  });

  it('a real PostgREST read offline returns an AbortError at once with no retry delay', async () => {
    setOnline(false);
    vi.useFakeTimers();
    const client = new PostgrestClient(`${BASE}/rest/v1`, { fetch: offlineAwareFetch });

    // No timers are advanced: a retrying builder would still be sleeping.
    const { data, error } = await client.from('daily_logs').select('*');

    expect(data).toBeNull();
    expect(error?.message).toMatch(/^AbortError/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('control: without the wrapper a failed PostgREST read is retried after a delay', async () => {
    setOnline(true);
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const client = new PostgrestClient(`${BASE}/rest/v1`, { fetch: offlineAwareFetch });

    const pending = client.from('daily_logs').select('*');
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(settled).toHaveBeenCalled();
  });
});

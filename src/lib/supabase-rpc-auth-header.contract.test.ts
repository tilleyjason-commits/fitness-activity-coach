import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Dependency contract for @supabase/supabase-js 2.110.7 / postgrest-js 2.110.7.
 * fetchWithAuth injects Authorization only when the request does not already
 * have one. PostgrestBuilder.setHeader clones headers onto that builder, so an
 * explicit Authorization survives a later shared-client access token.
 * Synthetic values only — this test must not print or retain real tokens.
 */

const URL = 'https://example.supabase.co';
const ANON = 'synthetic-anon-key';
const LATER = 'synthetic-later-token';
const PINNED = 'synthetic-pinned-token';

describe('supabase rpc Authorization header contract', () => {
  const clients: SupabaseClient[] = [];

  afterEach(async () => {
    await Promise.all(
      clients.splice(0).map((client) => client.removeAllChannels().catch(() => undefined)),
    );
  });

  it('does not replace an explicit builder Authorization with the shared client bearer', async () => {
    const authorization: string[] = [];
    const client = createClient(URL, ANON, {
      accessToken: async () => LATER,
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: async (_input, init) => {
          authorization.push(new Headers(init?.headers).get('authorization') ?? '');
          return new Response(JSON.stringify(null), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    clients.push(client);

    const payload = { p_workout_date: '2026-07-20', p_exercises: [], p_cardio: [] };
    const unbound = await client.rpc('save_workout', payload);
    expect(unbound.error).toBeNull();
    expect(authorization).toEqual([`Bearer ${LATER}`]);

    authorization.length = 0;
    const builder = client.rpc('save_workout', payload);
    expect(typeof builder.setHeader).toBe('function');
    const pinned = await builder.setHeader('Authorization', `Bearer ${PINNED}`);
    expect(pinned.error).toBeNull();
    expect(authorization).toEqual([`Bearer ${PINNED}`]);
  });
});

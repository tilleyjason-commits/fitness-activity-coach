// Supabase Edge Function (Deno) — calculate-macros
//
// POST { description: string, meal_slot: MealSlot }  (Authorization: user JWT required)
// → { foods, meal_total, provider, model }
//
// Typed meals and photos both go only to OpenRouter, with no-retention routing
// (openrouter.ts). There is no second service: when it is unavailable the user
// retries or enters the meal manually.
//
// Required secret: OPENROUTER_API_KEY
// (SUPABASE_URL / SUPABASE_ANON_KEY injected automatically)

import { createClient } from 'npm:@supabase/supabase-js@2';
import { createMacroHandler, type RateLimitDecision } from './handler.ts';
import { requestPhotoEstimate, requestTextEstimate } from './openrouter.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

/** A client scoped to the caller's JWT: auth.getUser() verifies the token and
 *  rpc() executes with auth.uid() = the verified user (RLS-safe). */
function userScopedClient(authHeader: string) {
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function verifyUser(authHeader: string): Promise<string | null> {
  const client = userScopedClient(authHeader);
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) return null;
  return data.user.id;
}

async function consumeRateLimit(_userId: string, authHeader: string): Promise<RateLimitDecision> {
  // The RPC derives the user from auth.uid() (the JWT on this client) — the
  // userId argument is informational only and never sent to the database.
  const client = userScopedClient(authHeader);
  const { data, error } = await client.rpc('consume_macro_calc_quota');
  if (error) {
    // Fail closed: if the quota RPC is unavailable we do not spend provider
    // budget on unmetered calls.
    throw new Error(`quota RPC failed: ${error.code ?? 'unknown'}`);
  }
  return data as RateLimitDecision;
}

const openRouterKey = () => Deno.env.get('OPENROUTER_API_KEY') ?? '';

const handler = createMacroHandler({
  verifyUser,
  consumeRateLimit,
  callTextProvider: (description, slot) => requestTextEstimate(description, slot, openRouterKey()),
  callPhotoProvider: (photo, slot) => requestPhotoEstimate(photo, slot, openRouterKey()),
  log: (...parts: string[]) => console.error(...parts),
});

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handler(req);
  } catch {
    // handler already catches; this is a belt-and-braces guard.
    return new Response(JSON.stringify({ error: { code: 'internal', message: 'Unexpected error.' } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});

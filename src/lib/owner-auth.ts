import { supabase } from './supabase';

/**
 * Resolves the active session's access token only when it belongs to
 * `expectedOwnerId`. Fails closed before any RPC/table write so a queued
 * replay for account A can never execute under account B's session or an
 * expired/signed-out session.
 */
export async function accessTokenForOwner(
  expectedOwnerId: string,
  operationLabel: string,
): Promise<string> {
  if (!expectedOwnerId) {
    throw new Error(`${operationLabel} refused: expected owner is required`);
  }
  let result: Awaited<ReturnType<typeof supabase.auth.getSession>> | undefined;
  try {
    result = await supabase.auth.getSession();
  } catch {
    throw new Error(`${operationLabel} refused: no active session`);
  }
  const session = result.data.session;
  const ownerId = session?.user?.id;
  const accessToken = session?.access_token;
  if (result.error || !ownerId || !accessToken) {
    throw new Error(`${operationLabel} refused: no active session`);
  }
  if (ownerId !== expectedOwnerId) {
    throw new Error(`${operationLabel} refused: active session does not match the expected owner`);
  }
  return accessToken;
}

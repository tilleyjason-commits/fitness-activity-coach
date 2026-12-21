import { supabase } from './supabase';
import {
  ACCOUNT_DELETED_CLEANUP_WARNING,
  ACCOUNT_DELETED_NOTICE,
  clearDeletedAccountDeviceData,
  clearPendingAccountDeletion,
  hasPendingAccountDeletion,
  listPendingAccountDeletions,
  setPostLogoutNotice,
} from './account-device-data';

/**
 * Whether the signed-in account still exists, judged from an auth.getUser()
 * answer. Used when a delete_own_account response was lost: the deletion may
 * have committed, and the dead refresh token will then sign the user out.
 */
export type AccountLookup =
  | { readonly status: 'gone' }
  | { readonly status: 'exists'; readonly userId: string }
  | { readonly status: 'unknown' };

// 401/403/404 with these codes describe the token or session, not the account,
// so they do not prove the user was deleted.
const TOKEN_PROBLEM_CODES = new Set([
  'bad_jwt',
  'no_authorization',
  'session_not_found',
  'session_expired',
  'refresh_token_not_found',
  'refresh_token_already_used',
]);

interface AuthErrorLike {
  status?: unknown;
  code?: unknown;
}

/** True when an auth error says the user no longer exists. */
export function isUserGoneError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, code } = error as AuthErrorLike;
  if (code === 'user_not_found') return true;
  if (typeof code === 'string' && TOKEN_PROBLEM_CODES.has(code)) return false;
  return status === 401 || status === 403 || status === 404;
}

export async function lookupAccount(accessToken?: string): Promise<AccountLookup> {
  try {
    const { data, error } = accessToken
      ? await supabase.auth.getUser(accessToken)
      : await supabase.auth.getUser();
    if (data?.user?.id) return { status: 'exists', userId: data.user.id };
    if (isUserGoneError(error)) return { status: 'gone' };
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

/** Cleans this device for a deleted account and queues the /login notice. */
export function finishDeletedAccountOnDevice(userId: string): 'cleared' | 'incomplete' {
  const { disposition } = clearDeletedAccountDeviceData(userId);
  if (disposition === 'cleared') {
    clearPendingAccountDeletion(userId);
    setPostLogoutNotice(ACCOUNT_DELETED_NOTICE, 'info');
  } else {
    setPostLogoutNotice(ACCOUNT_DELETED_CLEANUP_WARNING, 'warning');
  }
  return disposition;
}

export type PendingDeletionOutcome = 'none' | 'cleared' | 'incomplete' | 'still-exists' | 'unresolved';

/**
 * Resolves a pending-deletion marker for `userId` (written before the RPC).
 * Pass the session's access token when the session is already gone (SIGNED_OUT);
 * omit it to use the current session. Only acts on that same user's marker.
 */
export async function resolvePendingAccountDeletion(
  userId: string,
  accessToken?: string,
): Promise<PendingDeletionOutcome> {
  if (!hasPendingAccountDeletion(userId)) return 'none';
  const lookup = await lookupAccount(accessToken);
  if (lookup.status === 'gone') return finishDeletedAccountOnDevice(userId);
  if (lookup.status === 'exists' && lookup.userId === userId) {
    // The RPC did not commit: this is a confirmed failure, not a deletion.
    clearPendingAccountDeletion(userId);
    return 'still-exists';
  }
  return 'unresolved';
}

/**
 * App start with no session: if the stored session's refresh failed because
 * the user no longer exists, finish the cleanup for the one pending marker.
 * With several markers the owner of the failed session is unknown; do nothing.
 */
export function resolvePendingDeletionAfterFailedRefresh(error: unknown): PendingDeletionOutcome {
  if (!error || (error as AuthErrorLike).code !== 'user_not_found') return 'none';
  const pending = listPendingAccountDeletions();
  if (pending.length !== 1) return 'unresolved';
  return finishDeletedAccountOnDevice(pending[0]);
}

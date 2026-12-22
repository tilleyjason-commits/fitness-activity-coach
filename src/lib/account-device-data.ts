/**
 * Clears identifiable localStorage data for one deleted account.
 *
 * Ordinary sign-out does not call this (offline queues stay for next login).
 * Unscoped device preferences (theme, rest timer) and other accounts' keys are
 * preserved. Shared quarantine/legacy arrays are filtered only when valid JSON
 * arrays so corrupt data cannot wipe another user's entries.
 */

const EXACT_USER_PREFIXES = [
  'fac-workout-offline-queue-v1:',
  'fac-meal-offline-queue-v1:',
  'fac-daily-log-offline-queue-v1:',
  'fac-supplement-offline-queue-v1:',
  'fac-meal-favorites-v1:',
  'fac-workout-draft-v1:',
  'fac-workout-sync-v1:',
  'fac-reminder-prefs-v1:',
  'fac-profile-complete-v1:',
  'fac-profile-saved-v1:',
] as const;

/**
 * Written just before the delete_own_account RPC so a lost response cannot
 * strand this user's device data. Removed when device cleanup completes or the
 * RPC is confirmed to have failed. Not an owned key: it must outlive a partial
 * cleanup so the next attempt (SIGNED_OUT / app start) can finish the job.
 */
const PENDING_DELETION_PREFIX = 'fac-pending-account-deletion-v1:';

const NESTED_USER_PREFIXES = [
  'fac-workout-source-day-v1:',
  'fac-prefilled-v1:',
] as const;

const MIXED_QUEUE_KEYS = [
  'fac-workout-offline-queue-v1',
  'fac-workout-offline-queue-quarantine-v1',
  'fac-meal-offline-queue-quarantine-v1',
  'fac-daily-log-offline-queue-quarantine-v1',
  'fac-supplement-offline-queue-quarantine-v1',
] as const;

export interface DeviceCleanupResult {
  readonly disposition: 'cleared' | 'incomplete';
}

function isOwnedKey(userId: string, key: string): boolean {
  if (EXACT_USER_PREFIXES.some((prefix) => key === `${prefix}${userId}`)) return true;
  return NESTED_USER_PREFIXES.some((prefix) => key.startsWith(`${prefix}${userId}:`));
}

function filterMixedQueue(raw: string, userId: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!Array.isArray(parsed)) return raw;
  const kept = parsed.filter((item) => {
    if (!item || typeof item !== 'object' || !('userId' in item)) return true;
    return (item as { userId?: unknown }).userId !== userId;
  });
  if (kept.length === parsed.length) return raw;
  return kept.length === 0 ? null : JSON.stringify(kept);
}

function ownedKeysRemain(userId: string): boolean {
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && isOwnedKey(userId, key)) return true;
  }
  return false;
}

export function clearDeletedAccountDeviceData(userId: string): DeviceCleanupResult {
  if (!isValidUserId(userId)) {
    return { disposition: 'incomplete' };
  }
  try {
    const owned: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && isOwnedKey(userId, key)) owned.push(key);
    }
    for (const key of owned) {
      localStorage.removeItem(key);
    }
    for (const key of MIXED_QUEUE_KEYS) {
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const next = filterMixedQueue(raw, userId);
      if (next === raw) continue;
      if (next === null) localStorage.removeItem(key);
      else localStorage.setItem(key, next);
    }
    if (ownedKeysRemain(userId)) return { disposition: 'incomplete' };
    localStorage.removeItem(`${PENDING_DELETION_PREFIX}${userId}`);
    return { disposition: 'cleared' };
  } catch {
    return { disposition: 'incomplete' };
  }
}

function isValidUserId(userId: string): boolean {
  return userId.length > 0 && !userId.includes(':') && !userId.includes('/');
}

/** Returns false when the marker could not be written (storage blocked or full). */
export function markPendingAccountDeletion(userId: string): boolean {
  if (!isValidUserId(userId)) return false;
  try {
    localStorage.setItem(`${PENDING_DELETION_PREFIX}${userId}`, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

export function clearPendingAccountDeletion(userId: string): void {
  try {
    localStorage.removeItem(`${PENDING_DELETION_PREFIX}${userId}`);
  } catch {
    // Storage blocked: the marker stays and is re-checked later.
  }
}

export function hasPendingAccountDeletion(userId: string): boolean {
  try {
    return localStorage.getItem(`${PENDING_DELETION_PREFIX}${userId}`) !== null;
  } catch {
    return false;
  }
}

export function listPendingAccountDeletions(): string[] {
  const ids: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(PENDING_DELETION_PREFIX)) {
        const id = key.slice(PENDING_DELETION_PREFIX.length);
        if (isValidUserId(id)) ids.push(id);
      }
    }
  } catch {
    return [];
  }
  return ids;
}

export const ACCOUNT_DELETED_NOTICE = 'Your account has been deleted.';
export const ACCOUNT_DELETED_CLEANUP_WARNING =
  'Your account was deleted, but some data stored on this device could not be cleared. Clear site data in your browser settings if this is a shared device.';

/**
 * In-memory one-shot notice handoff across the AuthGuard redirect to /login
 * after account deletion (never relies on localStorage, which may have failed).
 *
 * Subscribable: auth-js can emit SIGNED_OUT (and so mount /login) before the
 * code that sets a notice runs, so Login must see a notice set after it mounted.
 */
export interface PostLogoutNotice {
  readonly text: string;
  readonly tone: 'info' | 'warning';
}

export const GLOBAL_SIGNOUT_PARTIAL_NOTICE =
  'This device is signed out, but other devices could not be signed out. Sign in and use Log out everywhere again.';

let postLogoutNotice: PostLogoutNotice | null = null;
const noticeListeners = new Set<() => void>();

function emitNoticeChange(): void {
  for (const listener of noticeListeners) listener();
}

export function setPostLogoutNotice(text: string, tone: 'info' | 'warning' = 'info'): void {
  postLogoutNotice = { text, tone };
  emitNoticeChange();
}

/** Reads the pending notice without clearing it (safe to call during render). */
export function peekPostLogoutNotice(): PostLogoutNotice | null {
  return postLogoutNotice;
}

/** Clears the pending notice; with an argument, only if it is still that notice. */
export function clearPostLogoutNotice(expected?: PostLogoutNotice): void {
  if (postLogoutNotice === null) return;
  if (expected && postLogoutNotice !== expected) return;
  postLogoutNotice = null;
  emitNoticeChange();
}

export function subscribePostLogoutNotice(listener: () => void): () => void {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
}

export function consumePostLogoutNotice(): PostLogoutNotice | null {
  const current = postLogoutNotice;
  clearPostLogoutNotice();
  return current;
}

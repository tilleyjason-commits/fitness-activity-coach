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
  'fac-meal-favorites-v1:',
  'fac-workout-draft-v1:',
  'fac-reminder-prefs-v1:',
  'fac-profile-complete-v1:',
] as const;

const NESTED_USER_PREFIXES = [
  'fac-workout-source-day-v1:',
  'fac-prefilled-v1:',
] as const;

const MIXED_QUEUE_KEYS = [
  'fac-workout-offline-queue-v1',
  'fac-workout-offline-queue-quarantine-v1',
  'fac-meal-offline-queue-quarantine-v1',
  'fac-daily-log-offline-queue-quarantine-v1',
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
  if (userId.length === 0 || userId.includes(':') || userId.includes('/')) {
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
    return { disposition: 'cleared' };
  } catch {
    return { disposition: 'incomplete' };
  }
}

/**
 * In-memory one-shot notice handoff across the AuthGuard redirect to /login
 * after account deletion (never relies on localStorage, which may have failed).
 */
let postLogoutNotice: { text: string; tone: 'info' | 'warning' } | null = null;

export function setPostLogoutNotice(text: string, tone: 'info' | 'warning' = 'info'): void {
  postLogoutNotice = { text, tone };
}

export function consumePostLogoutNotice(): { text: string; tone: 'info' | 'warning' } | null {
  const current = postLogoutNotice;
  postLogoutNotice = null;
  return current;
}

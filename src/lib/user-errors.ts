/**
 * Translates raw RPC, PostgREST, storage-trigger, and fetch errors into plain
 * user-facing copy while logging technical details to the console for debugging.
 *
 * Raw function names (save_meal, set_supplement_taken, ...), JS TypeErrors,
 * and Postgres / storage internals must never be shown directly in alerts.
 */

export type UserErrorContext = 'load' | 'save' | 'save-queued' | 'clear';

const NETWORK_ERROR_PATTERN =
  /failed to fetch|network\s?error|network request failed|load failed|err_internet_disconnected|err_network|fetch failed|econnrefused|enotfound|etimedout|offline|aborted|aborterror/i;

const SESSION_ERROR_PATTERN =
  /no active session|does not match the expected owner|expected owner is required|session has expired|jwt expired|not signed in|sign in again/i;

const TECHNICAL_ERROR_PATTERN =
  /\((?:save_meal|delete_meal|set_supplement_taken|save_workout|save_routine|replace_exercise_logs|delete_own_account)\)|typeerror:|aborterror:|pgrst\d*|relation\s+"|permission denied|row-level security|storage tables|duplicate key|violates\s+|not owned by caller|syntax error|failed to fetch|network\s?error|load failed|err_internet/i;

function extractRawMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

export function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function isOfflineOrNetworkError(error: unknown): boolean {
  if (isBrowserOffline()) return true;
  const raw = extractRawMessage(error);
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TypeError')) {
    if (!raw || NETWORK_ERROR_PATTERN.test(raw)) return true;
  }
  return NETWORK_ERROR_PATTERN.test(raw);
}

export function isSessionAuthError(error: unknown): boolean {
  return SESSION_ERROR_PATTERN.test(extractRawMessage(error));
}

export function looksTechnicalError(error: unknown): boolean {
  const raw = extractRawMessage(error);
  if (!raw) return true;
  return TECHNICAL_ERROR_PATTERN.test(raw) || isOfflineOrNetworkError(error) || isSessionAuthError(error);
}

/** Log raw technical detail to console without exposing it to the UI. */
export function logTechnicalError(scope: string, error: unknown): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error(`[${scope}]`, error);
  }
}

/**
 * Plain, actionable user-facing copy for load/save/queued/clear failures.
 * Never echoes raw RPC names, TypeErrors, Postgres errors, or storage triggers.
 */
export function friendlyErrorMessage(
  error: unknown,
  context: UserErrorContext,
): string {
  if (isSessionAuthError(error)) {
    if (context === 'save-queued') {
      return 'Saved on this device. Sign in again to sync.';
    }
    return 'Your session expired. Sign in again and try again.';
  }

  const offline = isOfflineOrNetworkError(error);

  switch (context) {
    case 'save-queued':
      return offline
        ? 'Offline — saved on this device, will sync when you’re back online.'
        : 'Saved on this device — couldn’t reach the server, will sync automatically.';
    case 'load':
      return isBrowserOffline()
        ? 'You’re offline. Check your connection and try again.'
        : offline
          ? 'Couldn’t load right now. Check your connection and try again.'
          : 'Couldn’t load right now. Please try again.';
    case 'clear':
      return offline
        ? 'You’re offline. Reconnect to clear this item.'
        : 'Couldn’t remove that right now. Please try again.';
    case 'save':
    default:
      return offline
        ? 'Couldn’t save. Check your connection and try again.'
        : 'Couldn’t save right now. Please try again.';
  }
}

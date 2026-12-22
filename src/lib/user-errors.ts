/**
 * Translates raw RPC, PostgREST, storage-trigger, and fetch errors into plain
 * user-facing copy while logging technical details to the console for debugging.
 *
 * Raw function names (save_meal, set_supplement_taken, ...), JS TypeErrors,
 * and Postgres / storage internals must never be shown directly in alerts.
 */

const DEVICE_STORAGE_MESSAGE =
  'Not saved. This change did not reach the server, and this device has no storage left to keep it. Leave this page open and try again.';

/**
 * This browser refused to store an offline change (storage full or blocked),
 * so the change exists only on screen. Never report it as saved or queued.
 */
export class DeviceStorageError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(DEVICE_STORAGE_MESSAGE);
    this.name = 'DeviceStorageError';
    if (options && 'cause' in options) (this as { cause?: unknown }).cause = options.cause;
  }
}

/** Also matches the bare message, for state that only keeps an error's text. */
export function isDeviceStorageError(error: unknown): boolean {
  return error instanceof DeviceStorageError || error === DEVICE_STORAGE_MESSAGE;
}

export type UserErrorContext = 'load' | 'save' | 'save-queued' | 'clear';

/**
 * Real fetch-layer failures only. Bare words like "offline" or "aborted" also
 * appear in server/Postgres text ("current transaction is aborted"), so they
 * must not on their own make an error look like a connectivity problem.
 */
const NETWORK_ERROR_PATTERN =
  /failed to fetch|networkerror when attempting to fetch|network\s?error|network request failed|load failed|err_internet_disconnected|err_network|fetch failed|econnrefused|enotfound|etimedout|\baborterror\b|the user aborted a request/i;

const SESSION_ERROR_PATTERN =
  /no active session|does not match the expected owner|expected owner is required|session has expired|jwt expired|not signed in|sign in again/i;

const TECHNICAL_ERROR_PATTERN =
  /\((?:save_meal|delete_meal|set_supplement_taken|save_workout|sync_workout|save_routine|replace_exercise_logs|delete_own_account)\)|typeerror:|aborterror:|pgrst\d*|relation\s+"|permission denied|row-level security|storage tables|duplicate key|violates\s+|not owned by caller|syntax error|current transaction is aborted|failed to fetch|network\s?error|load failed|err_internet/i;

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
  // An abort is how the offline fetch wrapper (and a cancelled request) fails.
  if (error instanceof Error && error.name === 'AbortError') return true;
  // A TypeError only counts when its message is a known fetch failure; an
  // empty TypeError is a code bug unless the browser is offline (above).
  return NETWORK_ERROR_PATTERN.test(extractRawMessage(error));
}

export function isSessionAuthError(error: unknown): boolean {
  return SESSION_ERROR_PATTERN.test(extractRawMessage(error));
}

/**
 * How a failed save should be handled:
 * - network: the request never got a server answer (offline, fetch failure).
 *   Keep it queued and retry automatically.
 * - session: the session is missing, expired or belongs to another account.
 *   Keep it queued; it syncs once the owner signs in again.
 * - temporary: the server answered but was busy or failing (408, 429, 5xx,
 *   statement timeout). Handled exactly like network: queued, retried
 *   automatically.
 * - rejected: the server answered and refused the change (RLS, constraint,
 *   deleted parent, ...). Keep it queued but never retry it automatically.
 */
export type SaveFailureKind = 'network' | 'session' | 'temporary' | 'rejected';

/** Sanitized reason for a rejected change. Stored on queue items; never raw text. */
export type RejectReason = 'not-owned' | 'permission' | 'constraint' | 'not-found' | 'server';

/** Postgres query_canceled, raised for statement_timeout. */
const STATEMENT_TIMEOUT_CODE = '57014';

/** HTTP status db.ts attaches to a failed request's Error, when it has one. */
export function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) && status > 0 ? status : undefined;
}

/** PostgREST / Postgres error code db.ts attaches to a failed request's Error. */
export function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/**
 * The server answered, but only to say it is busy or failing right now: a
 * request timeout, rate limit, any 5xx (gateway pages, empty 502s) or a
 * statement timeout. Errors without a status (plain strings, older queue
 * items) are never temporary.
 */
export function isTemporaryServerError(error: unknown): boolean {
  if (errorCodeOf(error) === STATEMENT_TIMEOUT_CODE) return true;
  const status = httpStatusOf(error);
  if (status === undefined) return false;
  return status === 408 || status === 429 || status >= 500;
}

export function classifySaveError(error: unknown): SaveFailureKind {
  // A browser that knows it is offline can't refresh a session either, so
  // treat everything as a connectivity problem until it is back online.
  if (isBrowserOffline()) return 'network';
  if (isSessionAuthError(error)) return 'session';
  if (isOfflineOrNetworkError(error)) return 'network';
  if (isTemporaryServerError(error)) return 'temporary';
  return 'rejected';
}

export function rejectReasonFor(error: unknown): RejectReason {
  const raw = extractRawMessage(error);
  if (/not owned/i.test(raw)) return 'not-owned';
  if (/permission denied|row-level security|\brls\b/i.test(raw)) return 'permission';
  if (/violates|duplicate key|constraint/i.test(raw)) return 'constraint';
  if (/not found|does not exist|no rows/i.test(raw)) return 'not-found';
  return 'server';
}

export const REJECTED_CHANGE_MESSAGE = 'The server didn’t accept this change. Try again or discard it.';

/**
 * For a queued change the server refused where the screen has no Retry or
 * Discard for it (the daily-log queue). No promise that it will sync.
 */
export const REJECTED_SAVE_MESSAGE = 'The server didn’t accept this change.';

export function looksTechnicalError(error: unknown): boolean {
  if (isDeviceStorageError(error)) return false;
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
  if (isDeviceStorageError(error)) return DEVICE_STORAGE_MESSAGE;
  // Offline first: a session that can't refresh while offline is a
  // connectivity problem, not a reason to ask the user to sign in again.
  if (isSessionAuthError(error) && !isBrowserOffline()) {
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
        : 'Saved on this device — the server couldn’t be reached or is busy. It will sync automatically.';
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

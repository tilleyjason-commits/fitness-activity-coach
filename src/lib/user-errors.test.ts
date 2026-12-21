import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifySaveError,
  friendlyErrorMessage,
  isOfflineOrNetworkError,
  logTechnicalError,
  looksTechnicalError,
} from '~/lib/user-errors';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('user-errors friendly copy helper (Issue #14)', () => {
  const RAW_TECHNICAL_SAMPLES = [
    'Supplement save failed (set_supplement_taken): TypeError: Failed to fetch',
    'Meal save failed (save_meal): TypeError: Failed to fetch',
    'Meal delete failed (delete_meal): permission denied for table meal_logs',
    'Workout save failed (save_workout): TypeError: Failed to fetch',
    'Training entries save failed (replace_exercise_logs): relation "exercise_logs" does not exist',
    'Direct deletion from storage tables is not allowed. Use the Storage API instead.',
    'AbortError: Offline',
  ];

  it('never leaks raw RPC names, TypeErrors, Postgres errors, or storage-trigger text', () => {
    for (const raw of RAW_TECHNICAL_SAMPLES) {
      expect(looksTechnicalError(new Error(raw))).toBe(true);
      for (const ctx of ['load', 'save', 'save-queued', 'clear'] as const) {
        const msg = friendlyErrorMessage(new Error(raw), ctx);
        expect(msg).not.toMatch(
          /set_supplement_taken|save_meal|delete_meal|save_workout|replace_exercise_logs|TypeError|Failed to fetch|AbortError|storage tables|relation "|permission denied/i,
        );
        expect(msg.length).toBeGreaterThan(10);
      }
    }
  });

  it('maps offline/network errors to clear offline copy', () => {
    const err = new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch');
    expect(isOfflineOrNetworkError(err)).toBe(true);
    expect(friendlyErrorMessage(err, 'save-queued')).toMatch(/offline.*saved on this device.*will sync/i);
    expect(friendlyErrorMessage(err, 'save')).toMatch(/check your connection/i);
    expect(friendlyErrorMessage(err, 'load')).toMatch(/connection|offline/i);
    expect(friendlyErrorMessage(err, 'clear')).toMatch(/offline|reconnect/i);
  });

  it('maps auth/session refusal errors to sign-in guidance', () => {
    const err = new Error('Supplement save refused: active session does not match the expected owner');
    expect(friendlyErrorMessage(err, 'save-queued')).toMatch(/sign in again/i);
    expect(friendlyErrorMessage(err, 'save')).toMatch(/sign in again/i);
  });

  it('logs technical details to console.error for debugging', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('Meal save failed (save_meal): TypeError: Failed to fetch');
    logTechnicalError('meal-save', err);
    expect(spy).toHaveBeenCalledWith('[meal-save]', err);
  });
});

describe('network classification is narrow (real fetch failures only)', () => {
  function setOnline(value: boolean) {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
  }

  afterEach(() => {
    delete (window.navigator as unknown as { onLine?: boolean }).onLine;
  });

  it.each([
    'TypeError: Failed to fetch',
    'Meal save failed (save_meal): TypeError: Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
    'Network request failed',
    'fetch failed',
    'AbortError: Offline',
    'AbortError: The user aborted a request.',
    'The user aborted a request.',
    'net::ERR_INTERNET_DISCONNECTED',
  ])('counts %j as a network failure', (message) => {
    setOnline(true);
    expect(isOfflineOrNetworkError(new Error(message))).toBe(true);
    expect(classifySaveError(new Error(message))).toBe('network');
  });

  it('counts an error named AbortError as network regardless of its message', () => {
    setOnline(true);
    const abort = new Error('Offline');
    abort.name = 'AbortError';
    expect(isOfflineOrNetworkError(abort)).toBe(true);
  });

  it.each([
    'Meal save failed (save_meal): current transaction is aborted, commands ignored until end of transaction block',
    'Supplement save failed (set_supplement_taken): supplement "offline-only" not owned by caller',
    'offline',
  ])('does not count server text %j as a network failure', (message) => {
    setOnline(true);
    expect(isOfflineOrNetworkError(new Error(message))).toBe(false);
    expect(classifySaveError(new Error(message))).toBe('rejected');
  });

  it('keeps Postgres "transaction is aborted" text out of the UI', () => {
    setOnline(true);
    const err = new Error('current transaction is aborted, commands ignored until end of transaction block');
    expect(looksTechnicalError(err)).toBe(true);
    expect(friendlyErrorMessage(err, 'save')).not.toMatch(/transaction/i);
  });

  it('treats an empty-message TypeError as network only when the browser is offline', () => {
    setOnline(true);
    expect(isOfflineOrNetworkError(new TypeError(''))).toBe(false);
    setOnline(false);
    expect(isOfflineOrNetworkError(new TypeError(''))).toBe(true);
  });

  it('shows offline copy, not sign-in copy, when offline and the session cannot refresh', () => {
    const err = new Error('Meal save refused: no active session');
    setOnline(false);
    expect(classifySaveError(err)).toBe('network');
    expect(friendlyErrorMessage(err, 'save-queued')).toMatch(/offline/i);
    expect(friendlyErrorMessage(err, 'save-queued')).not.toMatch(/sign in/i);
    expect(friendlyErrorMessage(err, 'save')).not.toMatch(/sign in/i);

    setOnline(true);
    expect(classifySaveError(err)).toBe('session');
    expect(friendlyErrorMessage(err, 'save-queued')).toMatch(/sign in again to sync/i);
  });
});

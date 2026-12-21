import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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

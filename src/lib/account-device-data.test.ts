import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDeletedAccountDeviceData,
  clearPendingAccountDeletion,
  hasPendingAccountDeletion,
  listPendingAccountDeletions,
  markPendingAccountDeletion,
} from './account-device-data';

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('clearDeletedAccountDeviceData', () => {
  it('removes all per-user keys for the deleted account while preserving other users and device prefs', () => {
    // Deleted user's exact keys
    localStorage.setItem('fac-workout-offline-queue-v1:user-a', JSON.stringify([{ userId: 'user-a' }]));
    localStorage.setItem('fac-meal-offline-queue-v1:user-a', JSON.stringify([{ userId: 'user-a' }]));
    localStorage.setItem('fac-daily-log-offline-queue-v1:user-a', JSON.stringify([{ userId: 'user-a' }]));
    localStorage.setItem('fac-meal-favorites-v1:user-a', JSON.stringify([{ id: 'fav-1' }]));
    localStorage.setItem('fac-workout-draft-v1:user-a', JSON.stringify({ date: '2026-12-21' }));
    localStorage.setItem('fac-reminder-prefs-v1:user-a', JSON.stringify({ enabled: true }));
    localStorage.setItem('fac-profile-complete-v1:user-a', '1');
    localStorage.setItem('fac-profile-saved-v1:user-a', '1');
    localStorage.setItem('fac-supplement-offline-queue-v1:user-a', JSON.stringify([{ userId: 'user-a' }]));
    // Deleted user's nested keys
    localStorage.setItem('fac-workout-source-day-v1:user-a:2026-12-20', 'Monday');
    localStorage.setItem('fac-prefilled-v1:user-a:2026-12-20', JSON.stringify(['bench']));

    // Another user's keys (must be preserved)
    localStorage.setItem('fac-supplement-offline-queue-v1:user-b', JSON.stringify([{ userId: 'user-b' }]));
    localStorage.setItem('fac-meal-favorites-v1:user-b', JSON.stringify([{ id: 'fav-b' }]));
    localStorage.setItem('fac-workout-draft-v1:user-b', JSON.stringify({ date: '2026-12-21' }));
    localStorage.setItem('fac-profile-complete-v1:user-b', '1');
    localStorage.setItem('fac-workout-source-day-v1:user-b:2026-12-20', 'Tuesday');
    localStorage.setItem('fac-prefilled-v1:user-b:2026-12-20', JSON.stringify(['squat']));

    // Unscoped device preferences (must be preserved)
    localStorage.setItem('fac-theme', 'dark');
    localStorage.setItem('fac-rest-timer-v1', JSON.stringify({ totalSeconds: 90, running: false, endAtMs: null, remainingWhenStoppedSec: 90 }));

    const result = clearDeletedAccountDeviceData('user-a');
    expect(result).toEqual({ disposition: 'cleared' });

    // Deleted user's keys are gone
    expect(localStorage.getItem('fac-workout-offline-queue-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-profile-saved-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-meal-offline-queue-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-daily-log-offline-queue-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-workout-draft-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-reminder-prefs-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-profile-complete-v1:user-a')).toBeNull();
    expect(localStorage.getItem('fac-workout-source-day-v1:user-a:2026-12-20')).toBeNull();
    expect(localStorage.getItem('fac-prefilled-v1:user-a:2026-12-20')).toBeNull();

    expect(localStorage.getItem('fac-supplement-offline-queue-v1:user-a')).toBeNull();

    // Other user's keys and device prefs remain intact
    expect(localStorage.getItem('fac-supplement-offline-queue-v1:user-b')).not.toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-b')).not.toBeNull();
    expect(localStorage.getItem('fac-workout-draft-v1:user-b')).not.toBeNull();
    expect(localStorage.getItem('fac-profile-complete-v1:user-b')).toBe('1');
    expect(localStorage.getItem('fac-workout-source-day-v1:user-b:2026-12-20')).toBe('Tuesday');
    expect(localStorage.getItem('fac-prefilled-v1:user-b:2026-12-20')).not.toBeNull();
    expect(localStorage.getItem('fac-theme')).toBe('dark');
    expect(localStorage.getItem('fac-rest-timer-v1')).not.toBeNull();
  });

  it('removes only the deleted user entries from mixed/quarantine queues and preserves other or unidentifiable entries', () => {
    localStorage.setItem(
      'fac-workout-offline-queue-quarantine-v1',
      JSON.stringify([
        { id: '1', userId: 'user-a' },
        { id: '2', userId: 'user-b' },
        { id: '3' },
      ]),
    );
    localStorage.setItem(
      'fac-meal-offline-queue-quarantine-v1',
      JSON.stringify([{ id: 'm1', userId: 'user-a' }]),
    );
    localStorage.setItem(
      'fac-supplement-offline-queue-quarantine-v1',
      JSON.stringify([{ id: 's1', userId: 'user-a' }, { id: 's2', userId: 'user-b' }]),
    );
    localStorage.setItem(
      'fac-daily-log-offline-queue-quarantine-v1',
      'not-valid-json',
    );
    localStorage.setItem(
      'fac-workout-offline-queue-v1',
      JSON.stringify([{ id: 'leg1', userId: 'user-a' }, { id: 'leg2', userId: 'user-b' }]),
    );

    const result = clearDeletedAccountDeviceData('user-a');
    expect(result).toEqual({ disposition: 'cleared' });

    expect(JSON.parse(localStorage.getItem('fac-workout-offline-queue-quarantine-v1') ?? '[]')).toEqual([
      { id: '2', userId: 'user-b' },
      { id: '3' },
    ]);
    expect(localStorage.getItem('fac-meal-offline-queue-quarantine-v1')).toBeNull();
    expect(JSON.parse(localStorage.getItem('fac-supplement-offline-queue-quarantine-v1') ?? '[]')).toEqual([
      { id: 's2', userId: 'user-b' },
    ]);
    expect(localStorage.getItem('fac-daily-log-offline-queue-quarantine-v1')).toBe('not-valid-json');
    expect(JSON.parse(localStorage.getItem('fac-workout-offline-queue-v1') ?? '[]')).toEqual([
      { id: 'leg2', userId: 'user-b' },
    ]);
  });

  it('reports incomplete without throwing when localStorage throws', () => {
    localStorage.setItem('fac-meal-favorites-v1:user-a', '[]');
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    expect(clearDeletedAccountDeviceData('user-a')).toEqual({ disposition: 'incomplete' });
  });

  it('reports incomplete for invalid user ids', () => {
    expect(clearDeletedAccountDeviceData('')).toEqual({ disposition: 'incomplete' });
    expect(clearDeletedAccountDeviceData('a:b')).toEqual({ disposition: 'incomplete' });
  });
});

describe('pending account deletion marker', () => {
  it('is removed by a completed cleanup, for that user only', () => {
    expect(markPendingAccountDeletion('user-a')).toBe(true);
    expect(markPendingAccountDeletion('user-b')).toBe(true);
    expect(listPendingAccountDeletions().sort()).toEqual(['user-a', 'user-b']);

    expect(clearDeletedAccountDeviceData('user-a')).toEqual({ disposition: 'cleared' });

    expect(hasPendingAccountDeletion('user-a')).toBe(false);
    expect(hasPendingAccountDeletion('user-b')).toBe(true);
  });

  it('survives an incomplete cleanup so a later attempt can finish', () => {
    markPendingAccountDeletion('user-a');
    localStorage.setItem('fac-meal-favorites-v1:user-a', '[]');
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    expect(clearDeletedAccountDeviceData('user-a')).toEqual({ disposition: 'incomplete' });
    vi.restoreAllMocks();
    expect(hasPendingAccountDeletion('user-a')).toBe(true);
  });

  it('is not written for invalid ids and reports a blocked write', () => {
    expect(markPendingAccountDeletion('a/b')).toBe(false);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(markPendingAccountDeletion('user-a')).toBe(false);
  });

  it('clears only the named marker', () => {
    markPendingAccountDeletion('user-a');
    markPendingAccountDeletion('user-b');
    clearPendingAccountDeletion('user-a');
    expect(listPendingAccountDeletions()).toEqual(['user-b']);
  });
});

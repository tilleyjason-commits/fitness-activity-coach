import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { ReminderScheduler } from '~/components/ReminderScheduler';
import { ProfileProvider } from '~/context/ProfileContext';
import { DEFAULT_REMINDER_PREFS, saveReminderPrefs } from '~/lib/reminders';
import { getProfile } from '~/lib/db';
import { announceProfileSaved } from '~/lib/profile-sync';
import type { Profile } from '~/lib/types';

/** Real timers and preferences: a change in Settings must count without a reload. */
const AUTH = { user: { id: 'user-1' } };
vi.mock('~/context/AuthContext', () => ({ useAuth: () => AUTH }));
vi.mock('~/lib/db', () => ({ getProfile: vi.fn().mockRejectedValue(new Error('offline')) }));

const shown: string[] = [];
class FakeNotification {
  static permission = 'granted';
  constructor(title: string) {
    shown.push(title);
  }
}

const at = (time: string | null) => ({ training_time: time }) as Profile;
const tree = (profile: Profile | null) => (
  <ProfileProvider userId="user-1" initialProfile={profile}>
    <ReminderScheduler />
  </ProfileProvider>
);
const save = (overrides: Partial<typeof DEFAULT_REMINDER_PREFS>) =>
  act(() => saveReminderPrefs('user-1', { ...DEFAULT_REMINDER_PREFS, ...overrides }));
const wait = (minutes: number) => act(() => vi.advanceTimersByTime(minutes * 60_000));

beforeEach(() => {
  localStorage.clear();
  shown.length = 0;
  vi.stubGlobal('Notification', FakeNotification);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 22, 9, 0));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reminder changes without a reload', () => {
  it('starts when reminders are turned on', () => {
    render(tree(at('11:00:00')));
    save({ enabled: true });
    wait(121);
    expect(shown).toEqual(['Training time']);
  });

  it('stops when reminders are turned off', () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    save({ enabled: false });
    wait(15 * 60);
    expect(shown).toEqual([]);
  });

  it('drops only the reminder that was turned off', () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    save({ enabled: true, categories: { ...DEFAULT_REMINDER_PREFS.categories, training: false } });
    wait(14 * 60);
    expect(shown).not.toContain('Training time');
    expect(shown).toContain('Wind down');
  });

  it('follows a new training time', () => {
    save({ enabled: true });
    const { rerender } = render(tree(at('11:00:00')));
    rerender(tree(at('10:00:00')));
    wait(61);
    expect(shown).toEqual(['Training time']);
    wait(60);
    expect(shown).toEqual(['Training time']);
  });

  it('follows a change made in another tab', () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    const key = Object.keys(localStorage)[0];
    localStorage.setItem(key, JSON.stringify({ ...DEFAULT_REMINDER_PREFS, enabled: false }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    wait(121);
    expect(shown).toEqual([]);
  });

  it('follows a training time saved in another tab', async () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    vi.mocked(getProfile).mockResolvedValueOnce(at('13:00:00'));
    announceProfileSaved('user-1');
    const key = Object.keys(localStorage).find((k) => k.includes('profile-saved'))!;
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    wait(3 * 60);
    expect(shown).toEqual([]);
    wait(61);
    expect(shown).toContain('Training time');
  });

  it('keeps a reminder that is due within the minute', () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    wait(119);
    act(() => vi.advanceTimersByTime(40_000));
    save({ enabled: true, categories: { ...DEFAULT_REMINDER_PREFS.categories, snack: false } });
    act(() => vi.advanceTimersByTime(19_999));
    expect(shown).toEqual([]);
    act(() => vi.advanceTimersByTime(1));
    expect(shown).toEqual(['Training time']);
  });

  it('does not repeat a reminder when a setting changes after it was shown', () => {
    save({ enabled: true });
    render(tree(at('11:00:00')));
    wait(121);
    save({ enabled: true, categories: { ...DEFAULT_REMINDER_PREFS.categories, snack: false } });
    wait(10);
    expect(shown).toEqual(['Training time']);
  });

  it('keeps the reminders when the profile cannot be read again', () => {
    save({ enabled: true });
    const { rerender } = render(tree(at('11:00:00')));
    rerender(tree(null));
    wait(121);
    expect(shown).toEqual(['Training time']);
  });

  it('does not guess a training time while the profile is unknown', () => {
    save({ enabled: true });
    render(tree(null));
    wait(15 * 60);
    expect(shown).toEqual([]);
  });

  it('stops listening after sign-out', () => {
    const { unmount } = render(tree(at('11:00:00')));
    unmount();
    save({ enabled: true });
    wait(15 * 60);
    expect(shown).toEqual([]);
  });
});

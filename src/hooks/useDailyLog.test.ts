import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { DailyLog } from '~/lib/types';
import {
  clearDailyLogSaveQueue,
  enqueueDailyLogSave,
  getPendingDailyLogSaves,
} from '~/lib/daily-log-offline-queue';

const USER = 'user-1';
const DATE = '2026-11-18';

const authState: { user: { id: string } | null } = { user: { id: USER } };

const db = {
  getDailyLog: vi.fn(),
  upsertDailyLog: vi.fn(),
};

vi.mock('~/lib/db', () => ({
  getDailyLog: (...args: unknown[]) => db.getDailyLog(...args),
  upsertDailyLog: (...args: unknown[]) => db.upsertDailyLog(...args),
}));

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: authState.user,
    session: null,
    loading: false,
    signIn: async () => null,
    signUp: async () => null,
    signOut: async () => {},
  }),
}));

function row(overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: 'log-1',
    user_id: USER,
    log_date: DATE,
    created_at: '2026-11-18T00:00:00Z',
    ...overrides,
  } as DailyLog;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearDailyLogSaveQueue(USER);
  authState.user = { id: USER };
  db.getDailyLog.mockResolvedValue(row());
  db.upsertDailyLog.mockImplementation(async (input: Partial<DailyLog>) => row({ ...input, id: 'saved' }));
});

describe('useDailyLog publish scope', () => {
  it('does not publish a daily-log read that started before a newer save', async () => {
    let resolveGet: (value: DailyLog | null) => void = () => {};
    db.getDailyLog.mockImplementation(
      () => new Promise<DailyLog | null>((resolve) => {
        resolveGet = resolve;
      }),
    );
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(db.getDailyLog).toHaveBeenCalledWith(USER, DATE));

    await act(async () => {
      await result.current.save({ weekly_weight_lb: 200 });
    });
    expect(result.current.log?.weekly_weight_lb).toBe(200);

    await act(async () => {
      resolveGet(row({ weekly_weight_lb: 180 }));
    });

    expect(result.current.log?.weekly_weight_lb).toBe(200);
  });

  it('does not publish a daily-log read after the selected date changes', async () => {
    const dateA = '2026-11-18';
    const dateB = '2026-11-19';
    let resolveFirst: (value: DailyLog | null) => void = () => {};
    db.getDailyLog.mockImplementationOnce(
      () => new Promise<DailyLog | null>((resolve) => {
        resolveFirst = resolve;
      }),
    );
    db.getDailyLog.mockResolvedValue(row({ log_date: dateB, weekly_weight_lb: 150 }));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result, rerender } = renderHook(({ date }) => useDailyLog(date), {
      initialProps: { date: dateA },
    });
    await waitFor(() => expect(db.getDailyLog).toHaveBeenCalledWith(USER, dateA));

    rerender({ date: dateB });
    await waitFor(() => expect(result.current.log?.log_date).toBe(dateB));

    await act(async () => {
      resolveFirst(row({ log_date: dateA, weekly_weight_lb: 180 }));
    });

    expect(result.current.log?.log_date).toBe(dateB);
    expect(result.current.log?.weekly_weight_lb).toBe(150);
  });

  it('does not publish a daily-log read after the signed-in user changes', async () => {
    let resolveFirst: (value: DailyLog | null) => void = () => {};
    db.getDailyLog.mockImplementationOnce(
      () => new Promise<DailyLog | null>((resolve) => {
        resolveFirst = resolve;
      }),
    );
    db.getDailyLog.mockResolvedValue(row({ user_id: 'user-2', weekly_weight_lb: 150 }));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result, rerender } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(db.getDailyLog).toHaveBeenCalledWith(USER, DATE));

    authState.user = { id: 'user-2' };
    rerender();
    await waitFor(() => expect(result.current.log?.user_id).toBe('user-2'));

    await act(async () => {
      resolveFirst(row({ user_id: USER, weekly_weight_lb: 180 }));
    });

    expect(result.current.log?.user_id).toBe('user-2');
    expect(result.current.log?.weekly_weight_lb).toBe(150);
  });

  it('drops the previous date\'s row when the read for a newly selected date fails', async () => {
    const dateA = '2026-11-18';
    const dateB = '2026-11-17';
    db.getDailyLog.mockImplementation(async (_user: string, date: string) => {
      if (date === dateA) return row({ id: 'log-a', log_date: dateA });
      throw new TypeError('Failed to fetch');
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result, rerender } = renderHook(({ date }) => useDailyLog(date), {
      initialProps: { date: dateA },
    });
    await waitFor(() => expect(result.current.log?.id).toBe('log-a'));

    rerender({ date: dateB });
    // Never hand back day A's row (or its id) while day B is selected.
    expect(result.current.log).toBeNull();
    await waitFor(() => expect(result.current.loadError).not.toBeNull());
    expect(result.current.log).toBeNull();
  });

  it('drops the row when a reload of the same date fails', async () => {
    db.getDailyLog.mockResolvedValueOnce(row({ id: 'log-a' }));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.log?.id).toBe('log-a'));

    db.getDailyLog.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => {
      await result.current.reload({ silent: true });
    });
    expect(result.current.loadError).not.toBeNull();
    expect(result.current.log).toBeNull();
  });

  it('keeps a still-pending current-date sync visible when replay writes one field then fails', async () => {
    enqueueDailyLogSave(USER, DATE, { weekly_weight_lb: 200 });
    let releaseFirst: (row: DailyLog) => void = () => {};
    let calls = 0;
    db.getDailyLog.mockResolvedValue(row({ weekly_weight_lb: null, sleep_quality: null }));
    db.upsertDailyLog.mockImplementation((_input: Partial<DailyLog>) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<DailyLog>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.reject(Object.assign(new Error('newer field failed'), { status: 503 }));
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      enqueueDailyLogSave(USER, DATE, { sleep_quality: 3 });
    });
    await act(async () => {
      releaseFirst(row({ ...db.upsertDailyLog.mock.calls[0][0], weekly_weight_lb: 200 }));
    });
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });

    expect(getPendingDailyLogSaves(USER).find((item) => item.date === DATE)?.patch.sleep_quality).toBe(3);
    expect(result.current.error).toMatch(/saved on this device/i);
    expect(result.current.error).not.toMatch(/newer field failed/);
    expect(result.current.pending).toBe(true);
    expect(result.current.log?.sleep_quality).toBe(3);
  });

  it('does not clear a newer save error when an older replay finishes', async () => {
    enqueueDailyLogSave(USER, DATE, { sleep_quality: 2 });
    let releaseFlush: (row: DailyLog) => void = () => {};
    db.getDailyLog.mockResolvedValue(row());
    db.upsertDailyLog.mockImplementation((input: Partial<DailyLog>) => {
      if (input.sleep_quality != null && input.weekly_weight_lb == null) {
        return new Promise<DailyLog>((resolve) => {
          releaseFlush = resolve;
        });
      }
      return Promise.reject(Object.assign(new Error('live save failed'), { status: 503 }));
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());

    let savePromise: Promise<DailyLog | null> = Promise.resolve(null);
    act(() => {
      savePromise = result.current.save({ weekly_weight_lb: 200 });
    });
    await act(async () => {
      releaseFlush(row({ sleep_quality: 2 }));
      await savePromise;
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.error).toMatch(/saved on this device/i);
    expect(result.current.error).not.toMatch(/live save failed/);
  });

  it('does not report a clean save when a field queued during the write then fails to sync', async () => {
    let releaseFirst: (row: DailyLog) => void = () => {};
    let calls = 0;
    db.getDailyLog.mockResolvedValue(row({ weekly_weight_lb: 100, sleep_quality: null }));
    db.upsertDailyLog.mockImplementation((_input: Partial<DailyLog>) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<DailyLog>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.reject(Object.assign(new Error('drain failed'), { status: 503 }));
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let savePromise: Promise<DailyLog | null> = Promise.resolve(null);
    act(() => {
      savePromise = result.current.save({ weekly_weight_lb: 180 });
    });
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalledTimes(1));
    act(() => {
      enqueueDailyLogSave(USER, DATE, { sleep_quality: 4 });
    });
    await act(async () => {
      releaseFirst(row({ weekly_weight_lb: 180, sleep_quality: null }));
      await savePromise;
    });

    expect(getPendingDailyLogSaves(USER).find((item) => item.date === DATE)?.patch.sleep_quality).toBe(4);
    expect(result.current.pending).toBe(true);
    expect(result.current.error).toMatch(/saved on this device/i);
    expect(result.current.error).not.toMatch(/drain failed/);
    expect(result.current.log?.sleep_quality).toBe(4);
    expect(result.current.log?.weekly_weight_lb).toBe(180);
  });

  it('publishes a field the same-date drain wrote, not only the pre-drain row', async () => {
    let releaseFirst: (row: DailyLog) => void = () => {};
    let calls = 0;
    db.getDailyLog.mockResolvedValue(row({ weekly_weight_lb: 100, sleep_quality: null }));
    db.upsertDailyLog.mockImplementation((input: Partial<DailyLog>) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<DailyLog>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(row({ weekly_weight_lb: 180, sleep_quality: input.sleep_quality ?? null }));
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let savePromise: Promise<DailyLog | null> = Promise.resolve(null);
    act(() => {
      savePromise = result.current.save({ weekly_weight_lb: 180 });
    });
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalledTimes(1));
    act(() => {
      enqueueDailyLogSave(USER, DATE, { sleep_quality: 4 });
    });
    await act(async () => {
      releaseFirst(row({ weekly_weight_lb: 180, sleep_quality: null }));
      await savePromise;
    });
    const saved = await savePromise;

    expect(getPendingDailyLogSaves(USER)).toEqual([]);
    expect(saved?.sleep_quality).toBe(4);
    expect(result.current.log?.sleep_quality).toBe(4);
    expect(result.current.pending).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('flushes a queued daily-log save automatically when the browser fires online', async () => {
    db.upsertDailyLog
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(row({ weekly_weight_lb: 195 }));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.save({ weekly_weight_lb: 195 });
    });
    expect(result.current.pending).toBe(true);
    expect(getPendingDailyLogSaves(USER)).toHaveLength(1);

    db.getDailyLog.mockResolvedValue(row({ weekly_weight_lb: 195 }));
    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(getPendingDailyLogSaves(USER)).toEqual([]));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.log?.weekly_weight_lb).toBe(195);
  });
});

describe('useDailyLog queued-save copy for a server rejection', () => {
  const NOT_OWNED = Object.assign(new Error('daily log not owned by caller'), { status: 403, code: '42501' });
  const BUSY = Object.assign(new Error('<html><body>503 Service Temporarily Unavailable</body></html>'), {
    status: 503,
  });

  it('says plainly the server did not accept a rejected save, without promising to sync', async () => {
    db.upsertDailyLog.mockRejectedValue(NOT_OWNED);
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.save({ weekly_weight_lb: 195 });
    });

    expect(getPendingDailyLogSaves(USER)).toHaveLength(1);
    expect(result.current.pending).toBe(true);
    expect(result.current.error).toBe('The server didn’t accept this change.');
  });

  it('keeps the will-sync copy for a temporary server failure', async () => {
    db.upsertDailyLog.mockRejectedValue(BUSY);
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.save({ weekly_weight_lb: 195 });
    });

    expect(result.current.pending).toBe(true);
    expect(result.current.error).toMatch(/saved on this device/i);
    expect(result.current.error).toMatch(/will sync automatically/i);
    expect(result.current.error).not.toMatch(/didn.t accept|html|503/i);
  });

  it('shows the rejection copy when a mount replay of a queued save is rejected', async () => {
    enqueueDailyLogSave(USER, DATE, { sleep_quality: 3 }, 'TypeError: Failed to fetch');
    db.upsertDailyLog.mockRejectedValue(NOT_OWNED);
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));

    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    await waitFor(() => expect(result.current.error).toBe('The server didn’t accept this change.'));
    expect(result.current.pending).toBe(true);
    expect(getPendingDailyLogSaves(USER)[0].lastFailureKind).toBe('rejected');
  });

  it('keeps the will-sync copy for a queued item from an older build that has no failure kind', async () => {
    localStorage.setItem(
      `fac-daily-log-offline-queue-v1:${USER}`,
      JSON.stringify([
        {
          id: `${DATE}-legacy`,
          userId: USER,
          date: DATE,
          patch: { sleep_quality: 3 },
          enqueuedAt: '2026-11-18T00:00:00Z',
          lastError: 'some old server text',
          attempts: 1,
        },
      ]),
    );
    // The mount replay never finishes, so only the stored item drives the copy.
    db.upsertDailyLog.mockImplementation(() => new Promise<DailyLog>(() => {}));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.pending).toBe(true);
    expect(result.current.error).toMatch(/saved on this device.*will sync automatically/i);
  });
});

describe('useDailyLog loadError', () => {
  it('reports a failed read as loadError and clears it when a retry succeeds', async () => {
    db.getDailyLog.mockRejectedValueOnce(new Error('network down'));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.loadError).not.toBeNull();
    expect(result.current.log).toBeNull();

    db.getDailyLog.mockResolvedValue(row({ weekly_weight_lb: 170 }));
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.loadError).toBeNull();
    expect(result.current.log?.weekly_weight_lb).toBe(170);
  });

  it('a silent reload keeps reporting the failed read until it succeeds', async () => {
    db.getDailyLog.mockRejectedValueOnce(new Error('network down'));
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result } = renderHook(() => useDailyLog(DATE));
    await waitFor(() => expect(result.current.loadError).not.toBeNull());

    let resolveRead!: (value: null) => void;
    db.getDailyLog.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    let pendingReload: Promise<unknown> = Promise.resolve();
    act(() => {
      pendingReload = result.current.reload({ silent: true });
    });
    expect(result.current.loadError).not.toBeNull();

    await act(async () => {
      resolveRead(null);
      await pendingReload;
    });
    expect(result.current.loadError).toBeNull();
  });

  it('a failed read for a new date never hands back the previous date row', async () => {
    const dateA = '2026-11-18';
    const dateB = '2026-11-19';
    db.getDailyLog.mockImplementation(async (_user: string, date: string) => {
      if (date === dateB) throw new Error('network down');
      return row({ id: 'log-A', log_date: dateA });
    });
    const { useDailyLog } = await import('~/hooks/useDailyLog');
    const { result, rerender } = renderHook(({ date }) => useDailyLog(date), {
      initialProps: { date: dateA },
    });
    await waitFor(() => expect(result.current.log?.id).toBe('log-A'));
    expect(result.current.loadError).toBeNull();

    rerender({ date: dateB });
    await waitFor(() => expect(result.current.loadError).not.toBeNull());

    expect(result.current.log).toBeNull();
  });
});

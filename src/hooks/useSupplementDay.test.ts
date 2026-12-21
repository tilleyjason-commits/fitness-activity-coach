import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  clearSupplementToggleQueue,
  enqueueSupplementToggle,
  getPendingSupplementToggles,
} from '~/lib/supplement-offline-queue';

const db = {
  getSupplementLogs: vi.fn(),
  setSupplementTaken: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getSupplementLogs: (...a: unknown[]) => db.getSupplementLogs(...a),
  setSupplementTaken: (...a: unknown[]) => db.setSupplementTaken(...a),
}));

const authState: { user: { id: string } | null } = { user: { id: 'user-1' } };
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

function logRow(supplementId: string, date = '2026-07-19') {
  return {
    id: `log-${supplementId}`,
    user_id: 'user-1',
    supplement_id: supplementId,
    log_date: date,
    created_at: `${date}T00:00:00Z`,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearSupplementToggleQueue('user-1');
  clearSupplementToggleQueue('user-2');
  authState.user = { id: 'user-1' };
  db.getSupplementLogs.mockResolvedValue([]);
  db.setSupplementTaken.mockResolvedValue(undefined);
});

describe('useSupplementDay', () => {
  it('loads the taken set for the date and overlays locally queued toggles', async () => {
    db.getSupplementLogs.mockResolvedValue([logRow('s1')]);
    enqueueSupplementToggle('user-1', '2026-07-19', 's2', true, 'offline');
    // Keep flush failing so the queued item stays pending and overlaid.
    db.setSupplementTaken.mockRejectedValue(new TypeError('Failed to fetch'));
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(db.getSupplementLogs).toHaveBeenCalledWith('user-1', '2026-07-19');
    expect(result.current.takenIds).toEqual(new Set(['s1', 's2']));
    expect(result.current.pendingIds.has('s2')).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('surfaces plain friendly load errors without raw technical text', async () => {
    db.getSupplementLogs.mockRejectedValue(new TypeError('Failed to fetch'));
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.error).toMatch(/couldn’t load|offline|try again/i);
    expect(result.current.error).not.toMatch(/TypeError|Failed to fetch/i);
  });

  it('toggle saves through the RPC wrapper with expectedOwnerId and keeps optimistic state on success', async () => {
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ok = false;
    await act(async () => {
      ok = await result.current.toggle('s2', true);
    });

    expect(ok).toBe(true);
    expect(db.setSupplementTaken).toHaveBeenCalledWith('s2', '2026-07-19', true, 'user-1');
    expect(result.current.takenIds.has('s2')).toBe(true);
    expect(result.current.errors.size).toBe(0);
    expect(result.current.pendingIds.size).toBe(0);
  });

  it('marks the item as saving while the RPC is in flight', async () => {
    let release!: () => void;
    db.setSupplementTaken.mockImplementation(
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.toggle('s2', true);
    });
    expect(result.current.savingIds.has('s2')).toBe(true);
    await waitFor(() => expect(db.setSupplementTaken).toHaveBeenCalledTimes(1));

    await act(async () => {
      release();
      await pending;
    });
    expect(result.current.savingIds.has('s2')).toBe(false);
  });

  it('keeps optimistic state and queues the toggle with plain will-sync copy on network failure', async () => {
    db.setSupplementTaken.mockRejectedValue(
      new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'),
    );
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ok = true;
    await act(async () => {
      ok = await result.current.toggle('s2', true);
    });

    expect(ok).toBe(false);
    // Optimistic state stays ON while queued offline.
    expect(result.current.takenIds.has('s2')).toBe(true);
    expect(result.current.pendingIds.get('s2')).toEqual({
      taken: true,
      rejected: false,
      message: expect.stringMatching(/saved on this device.*will sync/i),
    });
    expect(result.current.pendingIds.get('s2')?.message).not.toMatch(
      /set_supplement_taken|TypeError|Failed to fetch/i,
    );
    expect(result.current.errors.size).toBe(0);
    expect(getPendingSupplementToggles('user-1')).toHaveLength(1);
  });

  it('queues an untoggle failure optimistically as untaken instead of reverting', async () => {
    db.getSupplementLogs.mockResolvedValue([logRow('s1')]);
    db.setSupplementTaken.mockRejectedValue(new TypeError('Failed to fetch'));
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.toggle('s1', false);
    });

    expect(result.current.takenIds.has('s1')).toBe(false);
    expect(result.current.pendingIds.get('s1')?.taken).toBe(false);
    expect(getPendingSupplementToggles('user-1')[0]?.taken).toBe(false);
  });

  it('reverts and records a friendly item error if localStorage queueing itself fails', async () => {
    db.setSupplementTaken.mockRejectedValue(new Error('server error'));
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.toggle('s2', true);
    });

    setItemSpy.mockRestore();
    expect(result.current.takenIds.has('s2')).toBe(false);
    expect(result.current.errors.get('s2')?.taken).toBe(true);
    expect(result.current.errors.get('s2')?.message).toMatch(/couldn’t save/i);
  });

  it('does not leak a stale save failure into a newly selected date', async () => {
    let rejectOldSave!: (error: Error) => void;
    db.setSupplementTaken.mockImplementation(
      () => new Promise<void>((_resolve, reject) => { rejectOldSave = reject; }),
    );
    db.getSupplementLogs.mockImplementation(async (_userId: string, date: string) =>
      date === '2026-07-20' ? [logRow('new-day-supplement', date)] : [],
    );
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result, rerender } = renderHook(
      ({ date }) => useSupplementDay(date),
      { initialProps: { date: '2026-07-19' } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.toggle('old-day-supplement', true);
    });
    await waitFor(() => expect(db.setSupplementTaken).toHaveBeenCalledTimes(1));

    rerender({ date: '2026-07-20' });
    await waitFor(() => expect(result.current.takenIds.has('new-day-supplement')).toBe(true));

    await act(async () => {
      rejectOldSave(new Error('late old-day failure'));
      await pending;
    });

    expect(result.current.takenIds).toEqual(new Set(['new-day-supplement']));
    expect(result.current.errors.size).toBe(0);
    expect(result.current.pendingIds.size).toBe(0);
  });

  it('a successful retrySync clears the pending state and announces Saved', async () => {
    db.setSupplementTaken.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.toggle('s2', true);
    });
    expect(result.current.pendingIds.has('s2')).toBe(true);
    expect(result.current.syncMessage).toBeNull();

    db.setSupplementTaken.mockResolvedValueOnce(undefined);
    db.getSupplementLogs.mockResolvedValue([logRow('s2')]);
    await act(async () => {
      await result.current.retrySync();
    });

    expect(result.current.pendingIds.size).toBe(0);
    expect(result.current.takenIds.has('s2')).toBe(true);
    expect(result.current.syncMessage).toBe('Saved');
  });

  it('does not let an earlier server read paint over a newer toggle', async () => {
    let resolveLoad!: (rows: ReturnType<typeof logRow>[]) => void;
    db.getSupplementLogs.mockImplementation(
      () => new Promise((resolve) => { resolveLoad = resolve; }),
    );
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(db.getSupplementLogs).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.toggle('s2', true);
    });
    expect(result.current.takenIds.has('s2')).toBe(true);

    // Late initial read returns [] — must NOT overwrite s2.
    await act(async () => {
      resolveLoad([]);
      await Promise.resolve();
    });
    expect(result.current.takenIds.has('s2')).toBe(true);
  });

  it('handles an in-flight toggle followed by another toggle of the same supplement cleanly', async () => {
    const sent: boolean[] = [];
    let releaseFirst!: () => void;
    db.setSupplementTaken.mockImplementation((_id: string, _date: string, taken: boolean) => {
      sent.push(taken);
      if (sent.length === 1) {
        return new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve();
    });
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.toggle('s1', true);
    });
    await waitFor(() => expect(sent).toEqual([true]));

    // Second toggle of the same supplement while the first is still in flight.
    act(() => {
      p2 = result.current.toggle('s1', false);
    });
    expect(result.current.takenIds.has('s1')).toBe(false);

    await act(async () => {
      releaseFirst();
      await Promise.all([p1, p2]);
    });

    expect(sent).toEqual([true, false]);
    expect(result.current.takenIds.has('s1')).toBe(false);
    expect(result.current.savingIds.has('s1')).toBe(false);
    expect(getPendingSupplementToggles('user-1')).toEqual([]);
  });

  it('does not announce Saved on today when mount flush only synced an unrelated date', async () => {
    enqueueSupplementToggle('user-1', '2026-07-18', 's1', true, 'offline');
    db.setSupplementTaken.mockResolvedValue(undefined);
    const { useSupplementDay } = await import('~/hooks/useSupplementDay');

    const { result } = renderHook(() => useSupplementDay('2026-07-19'));
    await waitFor(() => expect(db.setSupplementTaken).toHaveBeenCalledWith('s1', '2026-07-18', true, 'user-1'));
    await waitFor(() => expect(getPendingSupplementToggles('user-1')).toEqual([]));

    expect(result.current.syncMessage).toBeNull();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyQueuedSupplementToggles,
  clearSupplementToggleQueue,
  dequeueSupplementToggle,
  discardQueuedSupplementToggle,
  enqueueSupplementToggle,
  flushSupplementToggleQueue,
  getPendingSupplementToggles,
  quarantineSupplementToggleQueue,
  saveSupplementToggleWithOfflineQueue,
} from '~/lib/supplement-offline-queue';

/**
 * Synthetic doubles only. Tokens below are fixtures, never real credentials.
 */

const USER_A = 'user-supp-a';
const USER_B = 'user-supp-b';
const DATE = '2026-12-21';
const SUPP = 'supp-creatine';
const TOKEN_A = 'synthetic-token-a';

const getSessionMock = vi.fn();
const rpcMock = vi.fn();
const setHeaderMock = vi.fn();

function rpcBuilder(result: { data: unknown; error: { message: string } | null }) {
  const builder = {
    setHeader(name: string, value: string) {
      setHeaderMock(name, value);
      return builder;
    },
    then(
      onFulfilled?: (value: typeof result) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) {
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

vi.mock('~/lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpcMock(...args),
    auth: {
      getSession: () => getSessionMock(),
    },
  },
  isSupabaseConfigured: true,
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearSupplementToggleQueue(USER_A);
  clearSupplementToggleQueue(USER_B);
  rpcMock.mockImplementation(() => rpcBuilder({ data: null, error: null }));
  getSessionMock.mockResolvedValue({
    data: { session: { user: { id: USER_A }, access_token: TOKEN_A } },
    error: null,
  });
});

describe('supplement offline queue', () => {
  it('queues a failed toggle and flushes it later, removing by id', async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(undefined);

    await expect(
      saveSupplementToggleWithOfflineQueue(USER_A, DATE, SUPP, true, save),
    ).rejects.toThrow(/Failed to fetch/);
    expect(getPendingSupplementToggles(USER_A)).toHaveLength(1);
    expect(getPendingSupplementToggles(USER_A)[0]).toMatchObject({
      userId: USER_A,
      date: DATE,
      supplementId: SUPP,
      taken: true,
    });

    const result = await flushSupplementToggleQueue(USER_A, save);
    expect(result).toEqual({
      flushed: 1,
      remaining: 0,
      flushedDates: [DATE],
      lastError: null,
    });
    expect(save).toHaveBeenLastCalledWith(SUPP, DATE, true);
    expect(getPendingSupplementToggles(USER_A)).toEqual([]);
  });

  it('latest toggle for the same (date, supplementId) wins without duplicating', () => {
    enqueueSupplementToggle(USER_A, DATE, SUPP, true, 'first');
    enqueueSupplementToggle(USER_A, DATE, SUPP, false, 'second');
    const pending = getPendingSupplementToggles(USER_A);
    expect(pending).toHaveLength(1);
    expect(pending[0].taken).toBe(false);
  });

  it('isolates queues per user and quarantines tampered mismatched userId entries', async () => {
    enqueueSupplementToggle(USER_A, DATE, SUPP, true);
    enqueueSupplementToggle(USER_B, DATE, 'supp-vitd', true);
    expect(getPendingSupplementToggles(USER_A)).toHaveLength(1);
    expect(getPendingSupplementToggles(USER_B)).toHaveLength(1);

    // Inject a tampered item owned by USER_B into USER_A's storage slot.
    const raw = JSON.parse(
      localStorage.getItem(`fac-supplement-offline-queue-v1:${USER_A}`) ?? '[]',
    ) as unknown[];
    raw.push({
      id: 'tampered-1',
      userId: USER_B,
      date: DATE,
      supplementId: 'supp-other',
      taken: true,
      enqueuedAt: '2026-12-21T00:00:00Z',
      attempts: 0,
    });
    localStorage.setItem(`fac-supplement-offline-queue-v1:${USER_A}`, JSON.stringify(raw));

    const save = vi.fn().mockResolvedValue(undefined);
    const result = await flushSupplementToggleQueue(USER_A, save);
    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(SUPP, DATE, true);
    expect(localStorage.getItem('fac-supplement-offline-queue-quarantine-v1')).toContain('tampered-1');

    // USER_B's own queue is untouched.
    expect(getPendingSupplementToggles(USER_B)).toHaveLength(1);
    quarantineSupplementToggleQueue(USER_B);
    expect(getPendingSupplementToggles(USER_B)).toHaveLength(0);
  });

  it('dequeues matching (date, supplementId) when a live save succeeds and leaves other keys to the caller\'s flush', async () => {
    enqueueSupplementToggle(USER_A, DATE, SUPP, false, 'offline');
    enqueueSupplementToggle(USER_A, DATE, 'supp-other', true, 'offline');
    const calls: Array<[string, string, boolean]> = [];
    const save = vi.fn(async (id: string, d: string, t: boolean) => {
      calls.push([id, d, t]);
    });

    await saveSupplementToggleWithOfflineQueue(USER_A, DATE, SUPP, true, save);
    await new Promise((r) => setTimeout(r, 0));

    // The live save never drains other keys behind the caller's back (the
    // hook's flush does, so it can refresh their pending notices).
    expect(calls).toEqual([[SUPP, DATE, true]]);
    expect(getPendingSupplementToggles(USER_A).map((item) => item.supplementId)).toEqual([
      'supp-other',
    ]);

    await flushSupplementToggleQueue(USER_A, save);
    expect(calls).toEqual([
      [SUPP, DATE, true],
      ['supp-other', DATE, true],
    ]);
    expect(getPendingSupplementToggles(USER_A)).toEqual([]);
  });

  it('in-flight live toggle followed by another toggle of the same supplement: newer state wins after success and failure', async () => {
    // 1. First live toggle (true) succeeds while second live toggle (false) is queued behind lock.
    const transmitted: boolean[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let entered = false;

    const p1 = saveSupplementToggleWithOfflineQueue(USER_A, DATE, SUPP, true, async (_id, _d, t) => {
      transmitted.push(t);
      if (transmitted.length === 1) {
        entered = true;
        await firstGate;
      }
    });
    await vi.waitFor(() => expect(entered).toBe(true));

    // Second live toggle (false) fails (connection dropped before second RPC).
    const p2 = saveSupplementToggleWithOfflineQueue(USER_A, DATE, SUPP, false, async (_id, _d, t) => {
      transmitted.push(t);
      throw new TypeError('Failed to fetch');
    });

    releaseFirst();
    await p1;
    await expect(p2).rejects.toThrow(/Failed to fetch/);

    expect(transmitted).toEqual([true, false]);
    expect(getPendingSupplementToggles(USER_A).map((i) => i.taken)).toEqual([false]);
  });

  it('in-flight flush does not delete a newer toggle queued during the save; newer toggle is sent last', async () => {
    enqueueSupplementToggle(USER_A, DATE, SUPP, true, 'offline');
    const submitted: boolean[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let entered = false;

    const flushPromise = flushSupplementToggleQueue(USER_A, async (_id, _d, taken) => {
      submitted.push(taken);
      if (submitted.length === 1) {
        entered = true;
        await gate;
      }
    });
    await vi.waitFor(() => expect(entered).toBe(true));

    // User toggles OFF while the flush of ON is still in flight.
    enqueueSupplementToggle(USER_A, DATE, SUPP, false, 'offline');
    releaseFirst();
    const result = await flushPromise;

    expect(submitted).toEqual([true, false]);
    expect(result.flushed).toBe(2);
    expect(result.remaining).toBe(0);
    expect(getPendingSupplementToggles(USER_A)).toEqual([]);
  });

  it('in-flight live failure does not overwrite a newer queued toggle for the same supplement', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;

    const failing = saveSupplementToggleWithOfflineQueue(USER_A, DATE, SUPP, true, async () => {
      entered = true;
      await gate;
      throw new Error('stale failure');
    });
    await vi.waitFor(() => expect(entered).toBe(true));

    enqueueSupplementToggle(USER_A, DATE, SUPP, false);
    release();
    await expect(failing).rejects.toThrow(/stale failure/);

    expect(getPendingSupplementToggles(USER_A).map((i) => i.taken)).toEqual([false]);
  });

  it('re-reads queue before each item so an item dequeued mid-flush is skipped', async () => {
    enqueueSupplementToggle(USER_A, DATE, 'supp-1', true);
    enqueueSupplementToggle(USER_A, DATE, 'supp-2', true);
    const saved: string[] = [];
    const result = await flushSupplementToggleQueue(USER_A, async (id) => {
      saved.push(id);
      if (id === 'supp-1') dequeueSupplementToggle(USER_A, DATE, 'supp-2');
    });
    expect(saved).toEqual(['supp-1']);
    expect(result.remaining).toBe(0);
  });

  it('applyQueuedSupplementToggles overlays queued taken and untaken toggles for the date only', () => {
    enqueueSupplementToggle(USER_A, DATE, 'supp-1', false);
    enqueueSupplementToggle(USER_A, DATE, 'supp-2', true);
    enqueueSupplementToggle(USER_A, '2026-12-20', 'supp-3', true);
    const merged = applyQueuedSupplementToggles(
      new Set(['supp-1', 'supp-4']),
      getPendingSupplementToggles(USER_A),
      DATE,
    );
    expect(merged).toEqual(new Set(['supp-2', 'supp-4']));
  });
});

describe('supplement queue failure classification (server rejections)', () => {
  const NOT_OWNED = new Error(
    'Supplement save failed (set_supplement_taken): supplement not owned by caller',
  );

  it('marks a server rejection as rejected with a sanitized reason; network stays pending', async () => {
    await expect(
      saveSupplementToggleWithOfflineQueue(USER_A, DATE, 'supp-1', true, vi.fn().mockRejectedValue(NOT_OWNED)),
    ).rejects.toThrow();
    await expect(
      saveSupplementToggleWithOfflineQueue(
        USER_A, DATE, 'supp-2', true,
        vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
      ),
    ).rejects.toThrow();
    const byId = Object.fromEntries(
      getPendingSupplementToggles(USER_A).map((item) => [item.supplementId, item]),
    );
    expect(byId['supp-1'].status).toBe('rejected');
    expect(byId['supp-1'].rejectReason).toBe('not-owned');
    expect(byId['supp-2'].status).not.toBe('rejected');
  });

  it('automatic flushes skip a rejected toggle; an explicit retry attempts it', async () => {
    await expect(
      saveSupplementToggleWithOfflineQueue(USER_A, DATE, 'supp-1', true, vi.fn().mockRejectedValue(NOT_OWNED)),
    ).rejects.toThrow();
    const save = vi.fn().mockResolvedValue(undefined);

    const automatic = await flushSupplementToggleQueue(USER_A, save);
    expect(save).not.toHaveBeenCalled();
    expect(automatic.remaining).toBe(1);

    await flushSupplementToggleQueue(USER_A, save, {
      retryRejected: { date: DATE, supplementId: 'supp-1' },
    });
    expect(save).toHaveBeenCalledWith('supp-1', DATE, true);
    expect(getPendingSupplementToggles(USER_A)).toEqual([]);
  });

  it('discard removes exactly that toggle by id', async () => {
    await expect(
      saveSupplementToggleWithOfflineQueue(USER_A, DATE, 'supp-1', true, vi.fn().mockRejectedValue(NOT_OWNED)),
    ).rejects.toThrow();
    enqueueSupplementToggle(USER_A, DATE, 'supp-2', true, 'TypeError: Failed to fetch');
    const rejected = getPendingSupplementToggles(USER_A).find((item) => item.supplementId === 'supp-1');

    discardQueuedSupplementToggle(USER_A, rejected!.id);
    expect(getPendingSupplementToggles(USER_A).map((item) => item.supplementId)).toEqual(['supp-2']);
  });

  it('a temporary server failure during a flush stays pending and the next automatic flush retries it', async () => {
    enqueueSupplementToggle(USER_A, DATE, 'supp-1', true, 'TypeError: Failed to fetch');
    const timeout = Object.assign(
      new Error('Supplement save failed (set_supplement_taken): canceling statement due to statement timeout'),
      { status: 500, code: '57014' },
    );
    const save = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValue(undefined);

    await flushSupplementToggleQueue(USER_A, save);
    const [item] = getPendingSupplementToggles(USER_A);
    expect(item.status).toBe('pending');
    expect(item.rejectReason).toBeUndefined();

    const next = await flushSupplementToggleQueue(USER_A, save);
    expect(save).toHaveBeenCalledTimes(2);
    expect(next.remaining).toBe(0);
  });

  it('flushes a persisted toggle from an older build that has no status field', async () => {
    localStorage.setItem(
      `fac-supplement-offline-queue-v1:${USER_A}`,
      JSON.stringify([
        {
          id: 'legacy-1',
          userId: USER_A,
          date: DATE,
          supplementId: 'supp-1',
          taken: true,
          enqueuedAt: '2026-11-01T00:00:00Z',
          lastError: 'TypeError: Failed to fetch',
          attempts: 1,
        },
      ]),
    );
    const save = vi.fn().mockResolvedValue(undefined);
    const result = await flushSupplementToggleQueue(USER_A, save);
    expect(save).toHaveBeenCalledWith('supp-1', DATE, true);
    expect(result.remaining).toBe(0);
  });
});

describe('setSupplementTaken owner credential binding for offline replay', () => {
  it('refuses a missing session before calling RPC and preserves the original owner queue', async () => {
    const { setSupplementTaken } = await import('~/lib/db');
    enqueueSupplementToggle(USER_A, DATE, SUPP, true, 'offline');
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    const result = await flushSupplementToggleQueue(USER_A, (id, d, t) =>
      setSupplementTaken(id, d, t, USER_A),
    );

    expect(result.flushed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.lastError).toMatch(/no active session/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
    expect(getPendingSupplementToggles(USER_A)).toHaveLength(1);
    expect(localStorage.getItem('fac-supplement-offline-queue-quarantine-v1')).toBeNull();
  });

  it('refuses a mismatched account session before calling RPC and preserves user A queue', async () => {
    const { setSupplementTaken } = await import('~/lib/db');
    enqueueSupplementToggle(USER_A, DATE, SUPP, true, 'offline');
    getSessionMock.mockResolvedValue({
      data: { session: { user: { id: USER_B }, access_token: 'synthetic-token-b' } },
      error: null,
    });

    const result = await flushSupplementToggleQueue(USER_A, (id, d, t) =>
      setSupplementTaken(id, d, t, USER_A),
    );

    expect(result.flushed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.lastError).toMatch(/does not match the expected owner/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
    expect(getPendingSupplementToggles(USER_A)).toHaveLength(1);
  });

  it('pins the owner access token on the set_supplement_taken RPC builder when session matches', async () => {
    const { setSupplementTaken } = await import('~/lib/db');
    enqueueSupplementToggle(USER_A, DATE, SUPP, true, 'offline');

    const result = await flushSupplementToggleQueue(USER_A, (id, d, t) =>
      setSupplementTaken(id, d, t, USER_A),
    );

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(rpcMock).toHaveBeenCalledWith('set_supplement_taken', {
      p_supplement_id: SUPP,
      p_log_date: DATE,
      p_taken: true,
    });
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', `Bearer ${TOKEN_A}`);
  });
});

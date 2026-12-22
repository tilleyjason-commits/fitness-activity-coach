import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkoutState } from '~/lib/types';
import {
  enqueueWorkoutSave,
  flushWorkoutSaveQueue,
  getPendingWorkoutSaves,
  saveWorkoutAheadOfQueue,
  saveWorkoutWithOfflineQueue,
} from '~/lib/workout-offline-queue';

/**
 * Synthetic doubles only. Tokens below are fixtures, never real credentials,
 * and this file must not log them.
 */

const OWNER = 'owner-a';
const OTHER = 'owner-b';
const TOKEN_AT_CHECK = 'synthetic-token-at-check';
const TOKEN_MUTATED = 'synthetic-token-mutated-after-rpc';
const TOKEN_REFRESHED = 'synthetic-token-after-refresh';

const getSessionMock = vi.fn();
const rpcMock = vi.fn();
const setHeaderMock = vi.fn();
const fromMock = vi.fn();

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
    from: (...args: unknown[]) => fromMock(...args),
    auth: {
      getSession: () => getSessionMock(),
    },
  },
  isSupabaseConfigured: true,
}));

const WORKOUT: WorkoutState = {
  date: '2026-07-20',
  exercises: [
    {
      exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
      targetSets: 1,
      targetReps: 8,
      targetWeight: 100,
      sets: [{ reps: 8, weight: 100, rir: null, completed: false }],
    },
  ],
  cardioExercises: [],
};

function sessionFor(userId: string, accessToken: string) {
  return {
    data: { session: { user: { id: userId }, access_token: accessToken } },
    error: null,
  };
}

function boundSave(ownerId: string) {
  return (snapshot: WorkoutState) => saveWorkoutState(ownerId, snapshot);
}

let saveWorkoutState: (expectedOwnerId: string, workout: WorkoutState) => Promise<void>;

describe('saveWorkoutState expected owner and per-request identity', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    rpcMock.mockImplementation(() => rpcBuilder({ data: { outcome: 'saved', version: 1 }, error: null }));
    getSessionMock.mockResolvedValue(sessionFor(OWNER, TOKEN_AT_CHECK));
    ({ saveWorkoutState } = await import('~/lib/workout-repo'));
  });

  it('refuses a missing session before any sync_workout RPC', async () => {
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    await expect(saveWorkoutState(OWNER, WORKOUT)).rejects.toThrow(
      'Workout save refused: no active session',
    );
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('refuses a session for a different account before any sync_workout RPC', async () => {
    getSessionMock.mockResolvedValue(sessionFor(OTHER, 'synthetic-other-token'));

    await expect(saveWorkoutState(OWNER, WORKOUT)).rejects.toThrow(
      'Workout save refused: active session does not match the expected owner',
    );
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
  });

  it('refuses a missing expected owner before reading a session', async () => {
    await expect(saveWorkoutState('', WORKOUT)).rejects.toThrow(
      'Workout save refused: expected owner is required',
    );
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('pins the token captured before the RPC builder when the session user matches', async () => {
    const session = sessionFor(OWNER, TOKEN_AT_CHECK);
    getSessionMock.mockResolvedValue(session);
    rpcMock.mockImplementation(() => {
      session.data.session.access_token = TOKEN_MUTATED;
      return rpcBuilder({ data: { outcome: 'saved', version: 1 }, error: null });
    });

    await saveWorkoutState(OWNER, WORKOUT);

    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [fn, payload] = rpcMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(fn).toBe('sync_workout');
    expect(payload.p_workout_date).toBe('2026-07-20');
    expect(JSON.stringify(payload)).not.toMatch(/user_?id/i);
    expect(setHeaderMock).toHaveBeenCalledTimes(1);
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', `Bearer ${TOKEN_AT_CHECK}`);
    expect(setHeaderMock.mock.calls[0]?.[1]).not.toContain(TOKEN_MUTATED);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('uses the refreshed token for the same account on the next request', async () => {
    getSessionMock
      .mockResolvedValueOnce(sessionFor(OWNER, TOKEN_AT_CHECK))
      .mockResolvedValueOnce(sessionFor(OWNER, TOKEN_REFRESHED));

    await saveWorkoutState(OWNER, WORKOUT);
    await saveWorkoutState(OWNER, WORKOUT);

    expect(setHeaderMock).toHaveBeenNthCalledWith(1, 'Authorization', `Bearer ${TOKEN_AT_CHECK}`);
    expect(setHeaderMock).toHaveBeenNthCalledWith(2, 'Authorization', `Bearer ${TOKEN_REFRESHED}`);
  });
});

describe('workout queue consumers and a missing active owner', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    rpcMock.mockImplementation(() => rpcBuilder({ data: { outcome: 'saved', version: 1 }, error: null }));
    ({ saveWorkoutState } = await import('~/lib/workout-repo'));
  });

  it('leaves the initiating account queue pending when there is no active session', async () => {
    enqueueWorkoutSave(OWNER, WORKOUT, 'offline');
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    const result = await flushWorkoutSaveQueue(OWNER, boundSave(OWNER));

    expect(result.flushed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.lastError).toBe('Workout save refused: no active session');
    expect(getPendingWorkoutSaves(OWNER)).toHaveLength(1);
    // An older queue item gains a workout id, so a retry is recognized.
    expect(getPendingWorkoutSaves(OWNER)[0]?.snapshot).toEqual({ ...WORKOUT, sessionId: expect.any(String) });
    expect(localStorage.getItem('fac-workout-offline-queue-quarantine-v1')).toBeNull();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('does not replay a queued snapshot under a different signed-in account', async () => {
    enqueueWorkoutSave(OWNER, WORKOUT, 'offline');
    getSessionMock.mockResolvedValue(sessionFor(OTHER, 'synthetic-other-token'));

    const result = await flushWorkoutSaveQueue(OWNER, boundSave(OWNER));

    expect(result.flushed).toBe(0);
    expect(result.lastError).toBe(
      'Workout save refused: active session does not match the expected owner',
    );
    expect(getPendingWorkoutSaves(OWNER)).toHaveLength(1);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
  });

  it('flushes a queued snapshot for the matching account with that request token', async () => {
    enqueueWorkoutSave(OWNER, WORKOUT, 'offline');
    getSessionMock.mockResolvedValue(sessionFor(OWNER, TOKEN_AT_CHECK));

    const result = await flushWorkoutSaveQueue(OWNER, boundSave(OWNER));

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(getPendingWorkoutSaves(OWNER)).toHaveLength(0);
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', `Bearer ${TOKEN_AT_CHECK}`);
    const payload = rpcMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(JSON.stringify(payload)).not.toMatch(/user_?id/i);
  });

  it('keeps a live save pending when the session disappears before the RPC', async () => {
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    await expect(saveWorkoutWithOfflineQueue(OWNER, WORKOUT, boundSave(OWNER))).rejects.toThrow(
      'Workout save refused: no active session',
    );
    expect(getPendingWorkoutSaves(OWNER)).toHaveLength(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('does not start a workout ahead of the queue without a matching session', async () => {
    getSessionMock.mockResolvedValue(sessionFor(OTHER, 'synthetic-other-token'));

    await expect(saveWorkoutAheadOfQueue(OWNER, WORKOUT, boundSave(OWNER))).rejects.toThrow(
      'Workout save refused: active session does not match the expected owner',
    );
    expect(getPendingWorkoutSaves(OWNER)).toHaveLength(0);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Owner credential binding for the writes the offline queues replay:
 * upsertDailyLog, saveMeal and setSupplementTaken. A missing or mismatched
 * session fails closed before any request; a matching session's token is
 * pinned on the request builder; a builder that can't pin it fails closed
 * instead of falling back to the shared client's current session.
 * Synthetic doubles only — tokens are fixtures, never real credentials.
 */

const OWNER = 'owner-a';
const OTHER = 'owner-b';
const TOKEN_A = 'synthetic-token-a';
const DATE = '2026-12-21';

const getSessionMock = vi.fn();
const fromMock = vi.fn();
const rpcMock = vi.fn();
const upsertMock = vi.fn();
const setHeaderMock = vi.fn();
const awaitedMock = vi.fn();

type Result = { data: unknown; error: { message: string } | null };

function thenable(result: Result, withSetHeader = true) {
  const builder: Record<string, unknown> = {
    then(onFulfilled?: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
      awaitedMock();
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  if (withSetHeader) {
    builder.setHeader = (name: string, value: string) => {
      setHeaderMock(name, value);
      return builder;
    };
  }
  return builder;
}

let builderHasSetHeader = true;

vi.mock('~/lib/supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => fromMock(...args),
    rpc: (...args: unknown[]) => rpcMock(...args),
    auth: { getSession: () => getSessionMock() },
  },
  isSupabaseConfigured: true,
}));

const ROW = { id: 'dl-1', user_id: OWNER, log_date: DATE };

beforeEach(() => {
  vi.clearAllMocks();
  builderHasSetHeader = true;
  getSessionMock.mockResolvedValue({
    data: { session: { user: { id: OWNER }, access_token: TOKEN_A } },
    error: null,
  });
  fromMock.mockImplementation(() => ({
    upsert: (...args: unknown[]) => {
      upsertMock(...args);
      return {
        select: () => ({ single: () => thenable({ data: ROW, error: null }, builderHasSetHeader) }),
      };
    },
  }));
  rpcMock.mockImplementation(() => thenable({ data: null, error: null }, builderHasSetHeader));
});

describe('upsertDailyLog owner binding', () => {
  const payload = { user_id: OWNER, log_date: DATE, day_of_week: 'Monday' };

  it('refuses a missing session before any request', async () => {
    const { upsertDailyLog } = await import('~/lib/db');
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    await expect(upsertDailyLog(payload, OWNER)).rejects.toThrow(/no active session/i);
    expect(fromMock).not.toHaveBeenCalled();
    expect(awaitedMock).not.toHaveBeenCalled();
  });

  it('refuses a session that belongs to another account before any request', async () => {
    const { upsertDailyLog } = await import('~/lib/db');
    getSessionMock.mockResolvedValue({
      data: { session: { user: { id: OTHER }, access_token: 'synthetic-token-b' } },
      error: null,
    });

    await expect(upsertDailyLog(payload, OWNER)).rejects.toThrow(/does not match the expected owner/i);
    expect(fromMock).not.toHaveBeenCalled();
    expect(awaitedMock).not.toHaveBeenCalled();
  });

  it('refuses an empty expected owner before any request', async () => {
    const { upsertDailyLog } = await import('~/lib/db');
    await expect(upsertDailyLog(payload, '')).rejects.toThrow(/expected owner is required/i);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('pins the owner token on the upsert when the session matches', async () => {
    const { upsertDailyLog } = await import('~/lib/db');

    await expect(upsertDailyLog(payload, OWNER)).resolves.toEqual(ROW);
    expect(fromMock).toHaveBeenCalledWith('daily_logs');
    expect(upsertMock).toHaveBeenCalledWith(payload, { onConflict: 'user_id,log_date' });
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', `Bearer ${TOKEN_A}`);
    expect(awaitedMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the builder cannot pin the owner token', async () => {
    const { upsertDailyLog } = await import('~/lib/db');
    builderHasSetHeader = false;

    await expect(upsertDailyLog(payload, OWNER)).rejects.toThrow(/refused/i);
    expect(awaitedMock).not.toHaveBeenCalled();
  });
});

describe('owner-bound RPC writes fail closed without setHeader', () => {
  it('saveMeal does not send without a pinned owner token', async () => {
    const { saveMeal } = await import('~/lib/db');
    builderHasSetHeader = false;

    await expect(
      saveMeal('dl-1', 'lunch', { rawInput: '', mealTime: null, foods: [] }, OWNER),
    ).rejects.toThrow(/refused/i);
    expect(awaitedMock).not.toHaveBeenCalled();
  });

  it('setSupplementTaken does not send without a pinned owner token', async () => {
    const { setSupplementTaken } = await import('~/lib/db');
    builderHasSetHeader = false;

    await expect(setSupplementTaken('supp-1', DATE, true, OWNER)).rejects.toThrow(/refused/i);
    expect(awaitedMock).not.toHaveBeenCalled();
  });
});

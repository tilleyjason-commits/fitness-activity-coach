import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifySaveError } from '~/lib/user-errors';

/**
 * The writers the offline queues replay must keep the HTTP status (and the
 * PostgREST/Postgres code) of a failed request on the thrown Error. Without
 * it a 503 HTML page, a 429 or an empty 502 looks like a permanent refusal.
 * postgrest-js returns `status` on the response next to `error`; the builder
 * doubles below return the same shape. Synthetic data only.
 */

const OWNER = 'owner-a';
const DATE = '2026-12-21';

type Response = {
  data: unknown;
  error: { message: string; code?: string } | null;
  status: number;
  statusText?: string;
};

const getSessionMock = vi.fn();
let response: Response = { data: null, error: null, status: 200 };

function builder(): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'upsert', 'single', 'maybeSingle']) {
    b[method] = () => b;
  }
  b.setHeader = () => b;
  b.then = (onFulfilled?: (value: Response) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(response).then(onFulfilled, onRejected);
  return b;
}

vi.mock('~/lib/supabase', () => ({
  supabase: {
    from: () => builder(),
    rpc: () => builder(),
    auth: { getSession: () => getSessionMock() },
  },
  isSupabaseConfigured: true,
}));

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({
    data: { session: { user: { id: OWNER }, access_token: 'synthetic-token-a' } },
    error: null,
  });
});

async function thrown(run: () => Promise<unknown>): Promise<Error & { status?: number; code?: string }> {
  try {
    await run();
  } catch (error) {
    return error as Error & { status?: number; code?: string };
  }
  throw new Error('expected the call to throw');
}

const writers: [string, () => Promise<unknown>][] = [
  [
    'saveMeal',
    async () => {
      const { saveMeal } = await import('~/lib/db');
      return saveMeal('dl-1', 'lunch', { rawInput: '', mealTime: null, foods: [] }, OWNER);
    },
  ],
  [
    'setSupplementTaken',
    async () => {
      const { setSupplementTaken } = await import('~/lib/db');
      return setSupplementTaken('supp-1', DATE, true, OWNER);
    },
  ],
  [
    'upsertDailyLog',
    async () => {
      const { upsertDailyLog } = await import('~/lib/db');
      return upsertDailyLog({ user_id: OWNER, log_date: DATE, day_of_week: 'Monday' }, OWNER);
    },
  ],
  [
    'getDailyLog',
    async () => {
      const { getDailyLog } = await import('~/lib/db');
      return getDailyLog(OWNER, DATE);
    },
  ],
  [
    'deleteMeal',
    async () => {
      const { deleteMeal } = await import('~/lib/db');
      return deleteMeal('dl-1', 'lunch');
    },
  ],
];

describe.each(writers)('%s keeps the HTTP status of a failed request', (_name, run) => {
  it('503 HTML gateway page: status kept, classified temporary', async () => {
    response = {
      data: null,
      error: { message: '<html><body>503 Service Temporarily Unavailable</body></html>' },
      status: 503,
      statusText: 'Service Unavailable',
    };
    const error = await thrown(run);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(503);
    expect(classifySaveError(error)).toBe('temporary');
  });

  it('429 rate limit: status kept, classified temporary', async () => {
    response = { data: null, error: { message: 'API rate limit exceeded' }, status: 429 };
    const error = await thrown(run);
    expect(error.status).toBe(429);
    expect(classifySaveError(error)).toBe('temporary');
  });

  it('empty 502: status kept, classified temporary', async () => {
    response = { data: null, error: { message: '' }, status: 502 };
    const error = await thrown(run);
    expect(error.status).toBe(502);
    expect(classifySaveError(error)).toBe('temporary');
  });

  it('statement timeout: Postgres code kept, classified temporary', async () => {
    response = {
      data: null,
      error: { message: 'canceling statement due to statement timeout', code: '57014' },
      status: 500,
    };
    const error = await thrown(run);
    expect(error.code).toBe('57014');
    expect(classifySaveError(error)).toBe('temporary');
  });

  it('400 "not owned" refusal: status and code kept, still rejected', async () => {
    response = { data: null, error: { message: 'daily log not owned by caller', code: 'P0001' }, status: 400 };
    const error = await thrown(run);
    expect(error.status).toBe(400);
    expect(error.code).toBe('P0001');
    expect(error.message).toMatch(/not owned by caller/);
    expect(classifySaveError(error)).toBe('rejected');
  });

  it('409 conflict: status kept, still rejected', async () => {
    response = {
      data: null,
      error: { message: 'duplicate key value violates unique constraint', code: '23505' },
      status: 409,
    };
    const error = await thrown(run);
    expect(error.status).toBe(409);
    expect(classifySaveError(error)).toBe('rejected');
  });

  it('a transport failure (status 0) stays a network failure', async () => {
    response = { data: null, error: { message: 'TypeError: Failed to fetch', code: '' }, status: 0 };
    const error = await thrown(run);
    expect(error.status).toBeUndefined();
    expect(error.code).toBeUndefined();
    expect(classifySaveError(error)).toBe('network');
  });
});

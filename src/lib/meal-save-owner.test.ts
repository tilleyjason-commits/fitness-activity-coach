import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMealSaveQueue,
  enqueueMealSave,
  flushMealSaveQueue,
  getPendingMealSaves,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';

const OWNER = 'meal-owner-a';
const OTHER = 'meal-owner-b';
const DATE = '2026-12-21';
const TOKEN_A = 'synthetic-meal-token-a';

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

const MEAL: QueuedMealInput = {
  rawInput: 'Protein bar',
  mealTime: '15:00',
  foods: [
    {
      food_name: 'Protein bar',
      quantity: 1,
      unit: 'bar',
      calories: 200,
      protein_g: 20,
      carbs_g: 22,
      fat_g: 6,
      confidence: null,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearMealSaveQueue(OWNER);
  clearMealSaveQueue(OTHER);
  rpcMock.mockImplementation(() => rpcBuilder({ data: 'meal-id', error: null }));
  getSessionMock.mockResolvedValue({
    data: { session: { user: { id: OWNER }, access_token: TOKEN_A } },
    error: null,
  });
});

describe('saveMeal owner credential binding for offline replay', () => {
  it('refuses a missing session before save_meal RPC and preserves owner queue', async () => {
    const { saveMeal } = await import('~/lib/db');
    enqueueMealSave(OWNER, DATE, 'snack', MEAL, 'offline');
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });

    const result = await flushMealSaveQueue(
      OWNER,
      async () => 'dl-1',
      (dlId, slot, input) => saveMeal(dlId, slot, input, OWNER),
    );

    expect(result.flushed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.lastError).toMatch(/no active session/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(setHeaderMock).not.toHaveBeenCalled();
    expect(getPendingMealSaves(OWNER)).toHaveLength(1);
    expect(localStorage.getItem('fac-meal-offline-queue-quarantine-v1')).toBeNull();
  });

  it('refuses a mismatched account session before save_meal RPC and preserves owner queue', async () => {
    const { saveMeal } = await import('~/lib/db');
    enqueueMealSave(OWNER, DATE, 'snack', MEAL, 'offline');
    getSessionMock.mockResolvedValue({
      data: { session: { user: { id: OTHER }, access_token: 'synthetic-other' } },
      error: null,
    });

    const result = await flushMealSaveQueue(
      OWNER,
      async () => 'dl-1',
      (dlId, slot, input) => saveMeal(dlId, slot, input, OWNER),
    );

    expect(result.flushed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.lastError).toMatch(/does not match the expected owner/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(getPendingMealSaves(OWNER)).toHaveLength(1);
  });

  it('pins the owner bearer token on save_meal RPC when session matches', async () => {
    const { saveMeal } = await import('~/lib/db');
    enqueueMealSave(OWNER, DATE, 'snack', MEAL, 'offline');

    const result = await flushMealSaveQueue(
      OWNER,
      async () => 'dl-1',
      (dlId, slot, input) => saveMeal(dlId, slot, input, OWNER),
    );

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.flushedDates).toEqual([DATE]);
    expect(rpcMock).toHaveBeenCalledWith('save_meal', expect.objectContaining({ p_meal_slot: 'snack' }));
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', `Bearer ${TOKEN_A}`);
  });
});

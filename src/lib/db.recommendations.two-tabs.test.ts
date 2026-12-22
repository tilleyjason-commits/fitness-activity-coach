import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rule, RuleResult } from '~/lib/evaluate';
import type { Recommendation } from '~/lib/types';

/**
 * Two tabs evaluating the same day at once. The fake table below behaves like
 * the real one: filters apply, writes stick, and (user, day, rule) is unique.
 */
type Row = Recommendation;
type Reply = { data: unknown; error: { message: string; code?: string } | null };

const table = vi.hoisted(() => ({
  rows: [] as unknown[],
  beforeInsert: null as null | (() => void),
  beforeUpdate: null as null | (() => void),
  insertError: null as null | { message: string; code?: string },
  inserts: 0,
}));
const rows = () => table.rows as Row[];
const same = (a: Row, b: Row) =>
  a.user_id === b.user_id && a.log_date === b.log_date && a.rule_id === b.rule_id;

vi.mock('~/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    from: () => {
      const filters: ((row: Row) => boolean)[] = [];
      let run = (): Reply => ({ data: rows().filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r })), error: null });
      const builder = {
        select: () => builder,
        eq: (column: keyof Row, value: unknown) => {
          filters.push((row) => row[column] === value);
          return builder;
        },
        not: (column: keyof Row, _operator: 'is', value: unknown) => {
          filters.push((row) => row[column] !== value);
          return builder;
        },
        update: (patch: Partial<Row>) => {
          run = () => {
            const hook = table.beforeUpdate;
            table.beforeUpdate = null;
            hook?.();
            const hit = rows().filter((r) => filters.every((f) => f(r)));
            hit.forEach((r) => Object.assign(r, patch));
            return { data: hit.map((r) => ({ id: r.id })), error: null };
          };
          return builder;
        },
        insert: (input: Partial<Row> | Partial<Row>[]) => {
          run = () => {
            table.inserts += 1;
            const hook = table.beforeInsert;
            table.beforeInsert = null;
            hook?.();
            if (table.insertError) return { data: null, error: table.insertError };
            const added = [input].flat().map((r, i) => ({ id: `new-${table.inserts}-${i}`, ...r }) as Row);
            // One statement: a single conflict refuses the whole batch.
            if (added.some((r) => rows().some((existing) => same(existing, r)))) {
              return { data: null, error: { message: 'duplicate key value', code: '23505' } };
            }
            table.rows.push(...added);
            return { data: null, error: null };
          };
          return builder;
        },
        then: (resolve: (r: Reply) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve().then(() => run()).then(resolve, reject),
      };
      return builder;
    },
  },
}));

const DAY = '2026-12-22';
const row = (ruleId: string, overrides: Partial<Row> = {}): Row => ({
  id: `other-${ruleId}`,
  user_id: 'user-1',
  log_date: DAY,
  rule_id: ruleId,
  message: 'missed',
  severity: 'medium',
  passed: false,
  dismissed: false,
  created_at: `${DAY}T12:00:00Z`,
  ...overrides,
});
const fail = (id: string): RuleResult => ({
  rule: { id, severity: 'medium' } as Rule,
  status: 'fail',
  message: 'missed',
});

beforeEach(() => {
  Object.assign(table, { rows: [], beforeInsert: null, beforeUpdate: null, insertError: null, inserts: 0 });
  vi.resetModules();
});

describe('another tab saves the same advice first', () => {
  it('uses the row of the other tab and still saves the rest', async () => {
    table.beforeInsert = () => table.rows.push(row('a'));
    const { syncRecommendations } = await import('~/lib/db');
    const active = await syncRecommendations('user-1', DAY, [fail('a'), fail('b')]);
    expect(active.map((r) => r.rule_id).sort()).toEqual(['a', 'b']);
    expect(rows().map((r) => r.rule_id).sort()).toEqual(['a', 'b']);
  });

  it('keeps it hidden when the user dismissed it there', async () => {
    table.beforeInsert = () => table.rows.push(row('a', { dismissed: true }));
    const { syncRecommendations } = await import('~/lib/db');
    expect(await syncRecommendations('user-1', DAY, [fail('a')])).toEqual([]);
    expect(rows()).toMatchObject([{ rule_id: 'a', passed: false, dismissed: true }]);
  });

  it('reports other save errors without trying again', async () => {
    table.insertError = { message: 'permission denied', code: '42501' };
    const { syncRecommendations } = await import('~/lib/db');
    await expect(syncRecommendations('user-1', DAY, [fail('a')])).rejects.toThrow('permission denied');
    expect(table.inserts).toBe(1);
  });

  it('gives up after a few tries instead of looping', async () => {
    table.insertError = { message: 'duplicate key value', code: '23505' };
    const { syncRecommendations } = await import('~/lib/db');
    await expect(syncRecommendations('user-1', DAY, [fail('a')])).rejects.toThrow('duplicate key value');
    expect(table.inserts).toBe(4);
  });

  it('does not undo a dismissal made while an old result is resurfacing', async () => {
    table.rows.push(row('a', { passed: true, dismissed: true }));
    // After this tab read the row, the other one resurfaced it and the user hid it.
    table.beforeUpdate = () => Object.assign(rows()[0], { passed: false, dismissed: true });
    const { syncRecommendations } = await import('~/lib/db');
    expect(await syncRecommendations('user-1', DAY, [fail('a')])).toEqual([]);
    expect(rows()[0]).toMatchObject({ passed: false, dismissed: true });
  });

  it('does not make a resolved row look dismissed when its text changes', async () => {
    table.rows.push(row('a', { message: 'old text' }));
    // After this tab read the row, the other one saw the rule pass.
    table.beforeUpdate = () => Object.assign(rows()[0], { passed: true, dismissed: true });
    const { syncRecommendations } = await import('~/lib/db');
    await syncRecommendations('user-1', DAY, [fail('a')]);
    expect(rows()[0]).toMatchObject({ passed: true, dismissed: true });
    // So a later failure shows again.
    expect(await syncRecommendations('user-1', DAY, [fail('a')])).toHaveLength(1);
  });

  it('still updates the text of a warning that holds', async () => {
    table.rows.push(row('a', { message: 'old text' }));
    const { syncRecommendations } = await import('~/lib/db');
    expect(await syncRecommendations('user-1', DAY, [fail('a')])).toMatchObject([{ message: 'missed' }]);
  });

  it('resolves a row whose flags are empty when the rule stops applying', async () => {
    table.rows.push(row('a', { passed: null as never, dismissed: null as never }));
    const { syncRecommendations } = await import('~/lib/db');
    await syncRecommendations('user-1', DAY, [{ ...fail('a'), status: 'skipped', skipReason: 'not_opted_in' }]);
    expect(rows()[0]).toMatchObject({ passed: true, dismissed: true });
  });

  it('does not turn a dismissal into a resolved row when the rule stops applying', async () => {
    table.rows.push(row('a'));
    table.beforeUpdate = () => Object.assign(rows()[0], { dismissed: true });
    const { syncRecommendations } = await import('~/lib/db');
    await syncRecommendations('user-1', DAY, [{ ...fail('a'), status: 'skipped', skipReason: 'not_opted_in' }]);
    expect(rows()[0]).toMatchObject({ passed: false, dismissed: true });
  });
});

describe('dismissing advice that has no row yet', () => {
  const input = { userId: 'user-1', logDate: DAY, ruleId: 'a', message: 'missed', severity: 'medium' as const };

  it('dismisses the row another tab just saved', async () => {
    table.beforeInsert = () => table.rows.push(row('a'));
    const { dismissLiveRecommendation } = await import('~/lib/db');
    await dismissLiveRecommendation(input);
    expect(rows()).toMatchObject([{ rule_id: 'a', passed: false, dismissed: true }]);
  });

  it('fails when the row can neither be saved nor found', async () => {
    table.insertError = { message: 'duplicate key value', code: '23505' };
    const { dismissLiveRecommendation } = await import('~/lib/db');
    await expect(dismissLiveRecommendation(input)).rejects.toThrow('duplicate key value');
  });
});

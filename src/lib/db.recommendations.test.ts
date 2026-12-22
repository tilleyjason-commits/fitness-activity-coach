import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rule, RuleResult } from '~/lib/evaluate';
import type { Recommendation } from '~/lib/types';

/**
 * Recommendation applicability reconciliation (SPEC correction 3):
 *  - rules for deactivated built-in supplements must stop displaying;
 *  - reactivating a supplement whose rule fails must be able to resurface the
 *    recommendation (the disable transition must not dismiss it forever);
 *  - manual user dismissals of failing rules are still respected.
 */

const rpcMock = vi.fn();
const fromMock = vi.fn();

vi.mock('~/lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpcMock(...args),
    from: (...args: unknown[]) => fromMock(...args),
  },
  isSupabaseConfigured: true,
}));

interface BuilderResult {
  data?: unknown;
  error?: { message: string } | null;
}

type Builder = Record<string, ReturnType<typeof vi.fn>> & {
  then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise<unknown>;
};

function createBuilder(result: BuilderResult = {}): Builder {
  const builder = {} as Builder;
  for (const method of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'not', 'gte', 'lte', 'order']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve, reject) =>
    Promise.resolve({ data: null, error: null, ...result }).then(resolve, reject);
  return builder;
}

/** Queue builders so each supabase.from() call gets the next canned result. */
function queueBuilders(...builders: Builder[]): void {
  let i = 0;
  fromMock.mockImplementation(() => {
    const builder = builders[Math.min(i, builders.length - 1)];
    i += 1;
    return builder;
  });
}

function makeRule(id: string): Rule {
  return {
    id,
    domain: 'supplements',
    description: id,
    trigger: 'log.day.complete',
    evaluate: 'true',
    pass: 'ok',
    fail: 'missed',
    severity: 'medium',
  };
}

function makeRec(overrides: Partial<Recommendation>): Recommendation {
  return {
    id: 'rec-1',
    user_id: 'user-1',
    log_date: '2026-07-20',
    rule_id: 'creatine_daily',
    message: 'Creatine MISSED.',
    severity: 'medium',
    passed: false,
    dismissed: false,
    created_at: '2026-07-20T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('reconcileInapplicableRecommendations', () => {
  it('hides existing rows for the given rule ids by marking them passed + dismissed', async () => {
    const builder = createBuilder();
    fromMock.mockReturnValue(builder);
    const { reconcileInapplicableRecommendations } = await import('~/lib/db');

    await reconcileInapplicableRecommendations('user-1', '2026-07-20', [
      'creatine_daily',
      'omega3_fish_oil',
    ]);

    expect(fromMock).toHaveBeenCalledWith('recommendations');
    expect(builder.update).toHaveBeenCalledWith({ passed: true, dismissed: true });
    expect(builder.eq.mock.calls).toEqual(
      expect.arrayContaining([
        ['user_id', 'user-1'],
        ['log_date', '2026-07-20'],
        ['passed', false],
      ]),
    );
    expect(builder.in).toHaveBeenCalledWith('rule_id', ['creatine_daily', 'omega3_fish_oil']);
  });

  it('is a no-op for an empty rule id list', async () => {
    const { reconcileInapplicableRecommendations } = await import('~/lib/db');

    await reconcileInapplicableRecommendations('user-1', '2026-07-20', []);

    expect(fromMock).not.toHaveBeenCalled();
  });

  it('throws on update errors', async () => {
    fromMock.mockReturnValue(createBuilder({ error: { message: 'update failed' } }));
    const { reconcileInapplicableRecommendations } = await import('~/lib/db');

    await expect(
      reconcileInapplicableRecommendations('user-1', '2026-07-20', ['creatine_daily']),
    ).rejects.toThrow(/update failed/);
  });
});

describe('dismissals persist as passed=false, dismissed=true', () => {
  it('dismissRecommendation clears passed so an auto-dismissed row stays a manual dismissal', async () => {
    const builder = createBuilder();
    fromMock.mockReturnValue(builder);
    const { dismissRecommendation } = await import('~/lib/db');

    await dismissRecommendation('rec-1');

    expect(builder.update).toHaveBeenCalledWith({ passed: false, dismissed: true });
    expect(builder.eq).toHaveBeenCalledWith('id', 'rec-1');
  });

  it('dismissLiveRecommendation inserts a dismissed row when none exists for user/date/rule', async () => {
    const updateBuilder = createBuilder({ data: [] });
    const insertBuilder = createBuilder();
    queueBuilders(updateBuilder, insertBuilder);
    const { dismissLiveRecommendation } = await import('~/lib/db');

    await dismissLiveRecommendation({
      userId: 'user-1',
      logDate: '2026-07-20',
      ruleId: 'evening_casein',
      message: 'Casein MISSED.',
      severity: 'medium',
    });

    expect(updateBuilder.update).toHaveBeenCalledWith({ passed: false, dismissed: true, message: 'Casein MISSED.' });
    expect(updateBuilder.eq.mock.calls).toEqual(
      expect.arrayContaining([
        ['user_id', 'user-1'],
        ['log_date', '2026-07-20'],
        ['rule_id', 'evening_casein'],
      ]),
    );
    expect(insertBuilder.insert).toHaveBeenCalledWith({
      user_id: 'user-1',
      log_date: '2026-07-20',
      rule_id: 'evening_casein',
      message: 'Casein MISSED.',
      severity: 'medium',
      passed: false,
      dismissed: true,
    });
  });

  it('dismissLiveRecommendation updates an existing row instead of inserting a duplicate', async () => {
    const updateBuilder = createBuilder({ data: [{ id: 'rec-9' }] });
    queueBuilders(updateBuilder);
    const { dismissLiveRecommendation } = await import('~/lib/db');

    await dismissLiveRecommendation({
      userId: 'user-1',
      logDate: '2026-07-20',
      ruleId: 'evening_casein',
      message: 'Casein MISSED.',
      severity: 'medium',
    });

    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(updateBuilder.insert).not.toHaveBeenCalled();
  });
});

describe('syncRecommendations reactivation behavior', () => {
  it('resurfaces an auto-dismissed (passed) recommendation when its rule fails again', async () => {
    // Row state produced by deactivation reconciliation (or by a pass): passed + dismissed.
    const existing = makeRec({ passed: true, dismissed: true, message: 'old message' });
    const refreshed = makeRec({ passed: false, dismissed: false });
    const selectExisting = createBuilder({ data: [existing] });
    const updateBuilder = createBuilder();
    const selectRefreshed = createBuilder({ data: [refreshed] });
    queueBuilders(selectExisting, updateBuilder, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    const results: RuleResult[] = [
      { rule: makeRule('creatine_daily'), status: 'fail', message: 'Creatine MISSED.' },
    ];
    const active = await syncRecommendations('user-1', '2026-07-20', results);

    expect(updateBuilder.update).toHaveBeenCalledWith({
      passed: false,
      message: 'Creatine MISSED.',
      dismissed: false,
    });
    expect(updateBuilder.eq).toHaveBeenCalledWith('id', 'rec-1');
    expect(active).toEqual([refreshed]);
  });

  it('leaves a manually dismissed failing recommendation dismissed', async () => {
    // User dismissed a live failure: passed=false, dismissed=true, same message.
    const existing = makeRec({ passed: false, dismissed: true });
    const selectExisting = createBuilder({ data: [existing] });
    const selectRefreshed = createBuilder({ data: [existing] });
    queueBuilders(selectExisting, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    const results: RuleResult[] = [
      { rule: makeRule('creatine_daily'), status: 'fail', message: 'Creatine MISSED.' },
    ];
    const active = await syncRecommendations('user-1', '2026-07-20', results);

    // No update issued and the dismissed row stays hidden.
    expect(selectExisting.update).not.toHaveBeenCalled();
    expect(selectRefreshed.update).not.toHaveBeenCalled();
    expect(active).toEqual([]);
  });

  it('hides an active stale recommendation when the rule is now skipped (e.g. cleared value or opt-out)', async () => {
    const existing = makeRec({
      rule_id: 'protein_daily_target',
      message: 'Protein at 150g — below 165g target.',
      passed: false,
      dismissed: false,
    });
    const resolved = makeRec({
      rule_id: 'protein_daily_target',
      message: 'Protein at 150g — below 165g target.',
      passed: true,
      dismissed: true,
    });
    const selectExisting = createBuilder({ data: [existing] });
    const updateBuilder = createBuilder();
    const selectRefreshed = createBuilder({ data: [resolved] });
    queueBuilders(selectExisting, updateBuilder, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    const results: RuleResult[] = [
      {
        rule: makeRule('protein_daily_target'),
        status: 'skipped',
        message: 'Daily protein minimum',
        skipReason: 'missing_input',
        missingFields: ['daily_protein'],
      },
    ];
    const active = await syncRecommendations('user-1', '2026-07-20', results);

    expect(updateBuilder.update).toHaveBeenCalledWith({ passed: true, dismissed: true });
    expect(active).toEqual([]);
  });

  it('hides an active recommendation when the user opted out of its coaching flag', async () => {
    const existing = makeRec({ rule_id: 'evening_casein', message: 'Casein MISSED.' });
    const selectExisting = createBuilder({ data: [existing] });
    const updateBuilder = createBuilder();
    const selectRefreshed = createBuilder({ data: [] });
    queueBuilders(selectExisting, updateBuilder, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    await syncRecommendations('user-1', '2026-07-20', [
      {
        rule: makeRule('evening_casein'),
        status: 'skipped',
        message: 'Casein',
        skipReason: 'not_opted_in',
      },
    ]);

    expect(updateBuilder.update).toHaveBeenCalledWith({ passed: true, dismissed: true });
  });

  it('never dismisses an active weekly recommendation because weekly context is missing', async () => {
    const existing = makeRec({
      rule_id: 'weekly_volume_check',
      message: 'Weekly volume 6 sets — below 12.',
    });
    const selectExisting = createBuilder({ data: [existing] });
    const selectRefreshed = createBuilder({ data: [existing] });
    queueBuilders(selectExisting, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    const active = await syncRecommendations('user-1', '2026-07-20', [
      {
        rule: makeRule('weekly_volume_check'),
        status: 'skipped',
        message: 'Weekly volume',
        skipReason: 'missing_input',
        missingFields: ['weekly_sets_per_muscle'],
      },
    ]);

    expect(selectExisting.update).not.toHaveBeenCalled();
    expect(selectRefreshed.update).not.toHaveBeenCalled();
    expect(active).toEqual([existing]);
  });

  it('treats a skip with no known reason (trigger off, evaluation error) as unknown, not passed', async () => {
    const existing = makeRec({ rule_id: 'creatine_daily' });
    const selectExisting = createBuilder({ data: [existing] });
    const selectRefreshed = createBuilder({ data: [existing] });
    queueBuilders(selectExisting, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    await syncRecommendations('user-1', '2026-07-20', [
      { rule: makeRule('creatine_daily'), status: 'skipped', message: 'Creatine', skipReason: 'error' },
      { rule: makeRule('other_rule'), status: 'skipped', message: 'Other' },
    ]);

    expect(selectExisting.update).not.toHaveBeenCalled();
    expect(selectRefreshed.update).not.toHaveBeenCalled();
  });

  it('serializes concurrent syncs for the same user and date', async () => {
    const events: string[] = [];
    let releaseFirstRead!: () => void;
    const firstRead = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    let reads = 0;
    fromMock.mockImplementation(() => {
      const builder = createBuilder({ data: [] });
      const n = ++reads;
      builder.then = (resolve, reject) => {
        events.push(`read-${n}-start`);
        const gate = n === 1 ? firstRead : Promise.resolve();
        return gate
          .then(() => {
            events.push(`read-${n}-end`);
            return { data: [], error: null };
          })
          .then(resolve, reject);
      };
      return builder;
    });
    const { syncRecommendations } = await import('~/lib/db');

    const a = syncRecommendations('user-1', '2026-07-20', []);
    const b = syncRecommendations('user-1', '2026-07-20', []);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Run B must not start reading while run A is still in flight.
    expect(events).toEqual(['read-1-start']);
    releaseFirstRead();
    await Promise.all([a, b]);
    expect(events).toEqual([
      'read-1-start',
      'read-1-end',
      'read-2-start',
      'read-2-end',
      'read-3-start',
      'read-3-end',
      'read-4-start',
      'read-4-end',
    ]);
  });
});

describe('syncRecommendations with several stored rows for one rule and date', () => {
  const manual = makeRec({ id: 'rec-dismissed', passed: false, dismissed: true });
  const active = makeRec({ id: 'rec-active', passed: false, dismissed: false, message: 'old message' });

  it.each([
    ['dismissed row first', [manual, active]],
    ['dismissed row last', [active, manual]],
  ])('keeps the manual dismissal in charge (%s)', async (_label, rows) => {
    // One builder serves the read, any update and the re-read.
    const table = createBuilder({ data: rows });
    fromMock.mockReturnValue(table);
    const { syncRecommendations } = await import('~/lib/db');

    const activeRecs = await syncRecommendations('user-1', '2026-07-20', [
      { rule: makeRule('creatine_daily'), status: 'fail', message: 'Creatine MISSED.' },
    ]);

    expect(table.update).not.toHaveBeenCalled();
    expect(activeRecs).toEqual([]);
  });

  it('resolves every unresolved row of the rule when it now passes', async () => {
    const updates: Array<{ patch: unknown; id: unknown }> = [];
    const selectExisting = createBuilder({ data: [manual, active] });
    const updateBuilder = createBuilder();
    let lastPatch: unknown = null;
    updateBuilder.update = vi.fn((patch: unknown) => {
      lastPatch = patch;
      return updateBuilder;
    });
    updateBuilder.eq = vi.fn((column: string, value: unknown) => {
      if (column === 'id') updates.push({ patch: lastPatch, id: value });
      return updateBuilder;
    });
    const selectRefreshed = createBuilder({ data: [] });
    queueBuilders(selectExisting, updateBuilder, updateBuilder, selectRefreshed);
    const { syncRecommendations } = await import('~/lib/db');

    await syncRecommendations('user-1', '2026-07-20', [
      { rule: makeRule('creatine_daily'), status: 'pass', message: 'Creatine taken.' },
    ]);

    expect(updates.map((u) => u.id).sort()).toEqual(['rec-active', 'rec-dismissed']);
    for (const u of updates) {
      expect(u.patch).toEqual({ passed: true, dismissed: true, message: 'Creatine taken.' });
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  applyWeekPreview,
  copyDay,
  previewNextWeek,
  type LoggedSession,
  type PlanDayDraft,
  type PlanExerciseDraft,
  type ScoredSet,
} from './training-surface';

/** 2026-12-14 is a Monday. */
const MONDAY = '2026-12-14';
const THURSDAY = '2026-12-17';

function exercise(targets: [number, number][], overrides: Partial<PlanExerciseDraft> = {}): PlanExerciseDraft {
  return {
    exerciseId: 'bench',
    name: 'Bench',
    muscleGroup: 'Chest',
    equipment: 'Barbell',
    logType: 'weight_reps',
    restSeconds: 90,
    supersetGroup: null,
    notes: '',
    sets: targets.map(([reps, weight], index) => ({
      setIndex: index + 1,
      setType: 'working',
      reps,
      weight,
      durationSeconds: null,
      restSeconds: 60 + index,
    })),
    ...overrides,
  };
}

function day(exercises: PlanExerciseDraft[], overrides: Partial<PlanDayDraft> = {}): PlanDayDraft {
  return { weekIndex: 1, dayIndex: 0, weekday: 'Monday', name: 'Push', restDay: false, exercises, ...overrides };
}

function session(date: string, ...sets: [number, number, number | null][][]): LoggedSession {
  return {
    date,
    exercises: sets.map((list) => ({
      exercise: { id: 'bench' },
      sets: list.map(([reps, weight, rir]): ScoredSet => ({ reps, weight, rir, completed: true })),
    })),
  };
}

const targets = (item: PlanDayDraft | undefined, index = 0) =>
  item?.exercises[index].sets.map((set) => [set.reps, set.weight]);
const week2 = (days: PlanDayDraft[], dayIndex = 0) =>
  days.find((item) => item.weekIndex === 2 && item.dayIndex === dayIndex);

describe('previewNextWeek', () => {
  it('proposes nothing when the load should hold', () => {
    const uneven = day([exercise([[8, 100], [10, 90]])]);
    expect(previewNextWeek([uneven], 1, []).changes).toEqual([]);
    expect(previewNextWeek([uneven], 1, [session(MONDAY, [[8, 100, 2], [10, 90, 2]])]).changes).toEqual([]);
  });

  it('changes each uneven set from its own target', () => {
    const pyramid = day([exercise([[12, 100], [10, 110], [8, 120], [6, 130]])]);
    const logged = session(MONDAY, [[12, 100, 1], [10, 110, 1], [8, 120, 0], [6, 130, 0]]);
    const preview = previewNextWeek([pyramid], 1, [logged]);
    expect(preview.changes[0].from).toBe('4 × 12/10/8/6 @ 100/110/120/130 lb');
    expect(targets(week2(applyWeekPreview([pyramid], 1, preview)))).toEqual([[12, 105], [10, 115], [8, 125], [6, 135]]);
  });

  it('adds a rep only to sets below 12', () => {
    const pyramid = day([exercise([[12, 100], [8, 120]])]);
    const preview = previewNextWeek([pyramid], 1, [session(MONDAY, [[12, 100, 3], [8, 120, 4]])]);
    expect(targets(week2(applyWeekPreview([pyramid], 1, preview)))).toEqual([[12, 100], [9, 120]]);
  });

  it('builds on the lifted weight when the plan has none', () => {
    const unweighted = day([exercise([[10, 0], [8, 0]])]);
    const preview = previewNextWeek([unweighted], 1, [session(MONDAY, [[10, 135, 1], [8, 145, 0]])]);
    expect(preview.changes[0].from).toBe('2 × 10/8, no weight set');
    expect(targets(week2(applyWeekPreview([unweighted], 1, preview)))).toEqual([[10, 140], [8, 150]]);
  });

  it('does not add load to a bodyweight exercise', () => {
    const bodyweight = day([exercise([[10, 0]])]);
    expect(previewNextWeek([bodyweight], 1, [session(MONDAY, [[10, 0, 0]])]).changes).toEqual([]);
  });

  it('holds when the logged weight was below the plan', () => {
    const planned = day([exercise([[8, 185]])]);
    expect(previewNextWeek([planned], 1, [session(MONDAY, [[8, 95, 1]])]).changes).toEqual([]);
  });

  it('ignores missing RIR instead of counting it as failure', () => {
    const planned = day([exercise([[8, 100], [8, 100], [8, 100]])]);
    const preview = previewNextWeek([planned], 1, [session(MONDAY, [[8, 100, null], [8, 100, null], [8, 100, 3]])]);
    expect(preview.changes[0].to).toBe('3 × 9 @ 100 lb');
  });

  it('judges an exercise planned on two days by the matching day only', () => {
    const heavy = day([exercise([[5, 200]])]);
    const light = day([exercise([[10, 150]])], { dayIndex: 3, weekday: 'Thursday', name: 'Light' });
    // Without a Thursday session, Monday's fives must not read as short reps.
    const monday = session(MONDAY, [[5, 200, 0]]);
    expect(previewNextWeek([heavy, light], 1, [monday]).changes.map((change) => change.dayIndex)).toEqual([0]);
    const both = previewNextWeek([heavy, light], 1, [session(THURSDAY, [[10, 150, 4]]), monday]);
    expect(both.changes.map((change) => [change.dayIndex, change.to])).toEqual([
      [0, '1 × 5 @ 205 lb'],
      [3, '1 × 11 @ 150 lb'],
    ]);
    const next = applyWeekPreview([heavy, light], 1, both);
    expect([targets(week2(next)), targets(week2(next, 3))]).toEqual([[[5, 205]], [[11, 150]]]);
  });

  it('accepts a shifted session when the exercise is planned once', () => {
    const planned = day([exercise([[8, 100]])]);
    expect(previewNextWeek([planned], 1, [session(THURSDAY, [[8, 100, 0]])]).changes).toHaveLength(1);
  });

  it('keeps two copies of an exercise on one day apart', () => {
    const twice = day([exercise([[5, 200]]), exercise([[12, 100]])]);
    const preview = previewNextWeek([twice], 1, [session(MONDAY, [[5, 200, 0]], [[12, 100, 2]])]);
    const next = week2(applyWeekPreview([twice], 1, preview));
    expect([targets(next, 0), targets(next, 1)]).toEqual([[[5, 205]], [[12, 100]]]);
  });

  it('does not progress sets that were not all done', () => {
    const planned = day([exercise([[8, 185], [8, 185], [8, 185]])]);
    expect(previewNextWeek([planned], 1, [session(MONDAY, [[8, 185, 1]])]).changes).toEqual([]);
    expect(previewNextWeek([planned], 1, [session(MONDAY, [[8, 185, 4], [8, 185, 4]])]).changes).toEqual([]);
    const unweighted = day([exercise([[8, 0], [8, 0]])]);
    expect(previewNextWeek([unweighted], 1, [session(MONDAY, [[8, 135, 0]])]).changes).toEqual([]);
  });

  it('leaves a skipped set without a weight alone when deloading', () => {
    const unweighted = day([exercise([[8, 0], [8, 0]])]);
    const preview = previewNextWeek([unweighted], 1, [session(MONDAY, [[5, 135, 0]])]);
    expect(preview.changes[0].targets).toEqual([{ reps: 8, weight: 120 }, null]);
  });

  it('resets reps only on sets that got more load', () => {
    const mixed = day([exercise([[12, 100], [15, 0]])]);
    const preview = previewNextWeek([mixed], 1, [session(MONDAY, [[12, 100, 3], [15, 0, 3]])]);
    expect(targets(week2(applyWeekPreview([mixed], 1, preview)))).toEqual([[8, 105], [15, 0]]);
  });

  it.each([[5, 4], [8, 7], [1, 0]])('does not add load when %i reps were planned and %i done', (planned, done) => {
    const item = day([exercise([[planned, 225]])]);
    expect(previewNextWeek([item], 1, [session(MONDAY, [[done, 225, 0]])]).changes).toEqual([]);
    expect(previewNextWeek([item], 1, [session(MONDAY, [[done, 225, 3]])]).changes).toEqual([]);
  });

  it('does not deload when fewer reps came from lifting heavier than planned', () => {
    const planned = day([exercise([[8, 185]])]);
    expect(previewNextWeek([planned], 1, [session(MONDAY, [[6, 205, 1]])]).changes).toEqual([]);
    expect(previewNextWeek([planned], 1, [session(MONDAY, [[6, 185, 1]])]).changes[0].to).toBe('1 × 8 @ 165 lb');
  });

  it('looks past a newer session with only warm-ups', () => {
    const planned = day([exercise([[8, 100]])]);
    // Same weekday, so only the warm-up rule can tell the two apart.
    const warmUp = session(MONDAY, [[5, 45, null]]);
    warmUp.exercises[0].sets[0].setType = 'warmup';
    expect(previewNextWeek([planned], 1, [warmUp, session(MONDAY, [[8, 100, 0]])]).changes).toHaveLength(1);
  });

  it('leaves timed exercises alone', () => {
    const timed = day([exercise([[8, 0]], { logType: 'duration' })]);
    expect(previewNextWeek([timed], 1, [session(MONDAY, [[8, 20, 0]])]).changes).toEqual([]);
  });
});

describe('applyWeekPreview', () => {
  const planned = day([exercise([[8, 100], [8, 100]])]);
  const row = { ...day([exercise([[10, 80]], { exerciseId: 'row', name: 'Row' })]), dayIndex: 1, weekday: 'Tuesday', name: 'Pull' };
  const logged = [session(MONDAY, [[8, 100, 0], [8, 100, 0]])];

  it('copies the whole week when the next one is empty', () => {
    const emptyNext = day([], { weekIndex: 2 });
    const days = [planned, row, emptyNext];
    const preview = previewNextWeek(days, 1, logged);
    expect(preview.copiesWeek).toBe(true);
    const next = applyWeekPreview(days, 1, preview);
    expect(next.filter((item) => item.weekIndex === 2)).toHaveLength(2);
    expect(targets(week2(next))).toEqual([[8, 105], [8, 105]]);
    expect(targets(week2(next, 1))).toEqual([[10, 80]]);
    expect(targets(planned)).toEqual([[8, 100], [8, 100]]);
  });

  it('patches only working reps and weight in a week that is already planned', () => {
    const existing = exercise([[5, 45], [6, 90], [6, 90], [6, 80]], { notes: 'pause' });
    existing.sets[0].setType = 'warmup';
    const days = [planned, day([existing], { weekIndex: 2, name: 'Mine' })];
    const preview = previewNextWeek(days, 1, logged);
    expect(preview.copiesWeek).toBe(false);
    expect(preview.changes[0].from).toBe('3 × 6 @ 90/90/80 lb');
    const next = week2(applyWeekPreview(days, 1, preview));
    expect(targets(next)).toEqual([[5, 45], [8, 105], [8, 105], [6, 80]]);
    expect(next?.name).toBe('Mine');
    expect(next?.exercises[0].notes).toBe('pause');
    expect(next?.exercises[0].sets.map((set) => set.restSeconds)).toEqual([60, 61, 62, 63]);
  });

  it('names exercises the planned next week does not have', () => {
    const days = [planned, { ...row, weekIndex: 2 }];
    const preview = previewNextWeek(days, 1, logged);
    expect(preview.changes).toEqual([]);
    expect(preview.missing).toEqual(['Bench']);
  });
});

describe('copyDay', () => {
  it('gives the copy the weekday of its destination', () => {
    const copied = copyDay([], day([], { name: 'Monday' }), 1, 1)[0];
    expect([copied.weekday, copied.name]).toEqual(['Tuesday', 'Tuesday']);
    expect(copyDay([], day([]), 1, 1)[0].name).toBe('Push');
  });

  it('does not copy the exercises a rest day is about to lose', () => {
    expect(copyDay([], day([exercise([[8, 100]])], { restDay: true }), 1, 1)[0].exercises).toEqual([]);
  });
});

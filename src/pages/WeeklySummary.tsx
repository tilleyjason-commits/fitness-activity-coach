import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { addDays, format, startOfWeek, subDays } from 'date-fns';
import { CheckCircle2, ChevronLeft, ChevronRight, RefreshCw, Target } from 'lucide-react';
import {
  Bar,
  BarChart,
  Cell,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { useSupplements } from '~/hooks/useSupplements';
import { activeSlugSet } from '~/lib/supplements';
import {
  dismissLiveRecommendation,
  dismissRecommendation,
  getExerciseLogs,
  getLogsBetween,
  getRecommendationsBetween,
  upsertWeeklySummary,
} from '~/lib/db';
import {
  RANGE_WEEKS,
  bucketWeeks,
  computeLoggingStreak,
  daysLoggedInRange,
  rangeStart,
  type RangeWeeks,
  type WeekBucket,
} from '~/lib/trends';
import {
  computeAreaScores,
  computeWeeklyDerived,
  firstScoredDay,
  getRuleById,
  reconcileWeekRecommendations,
  trainingDaysOf,
  weeklyPriorityMessage,
  type AreaScore,
  type WeekScoring,
  type WeeklyDerived,
} from '~/lib/evaluate';
import { CHART, resolveTargets } from '~/lib/constants';
import { compareLifts, type LiftComparison } from '~/lib/training-surface';
import { getCompletedWorkoutsBetween, getWeeklyRoutines } from '~/lib/workout-repo';
import type { DailyLog, ExerciseLog, Recommendation } from '~/lib/types';
import { PageHeader } from '~/components/PageHeader';

const ProgressSurfaces = lazy(() => import('~/components/ProgressSurfaces'));
import { RecommendationCard } from '~/components/RecommendationCard';
import { SkeletonCard } from '~/components/Skeleton';
import { useIsDark } from '~/hooks/useIsDark';

const WEAKEST_BAR_COLOR = '#f59e0b'; // amber-500 — flags the weakest domain

/** How long Week detail waits on the first trend-range query after the week loads. */
const RANGE_WAIT_CAP_MS = 2500;

function average(values: number[], decimals = 0): number | null {
  if (values.length === 0) return null;
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const factor = 10 ** decimals;
  return Math.round(avg * factor) / factor;
}

function recommendationAction(ruleId: string, domain: string | undefined): { to: string; label: string } {
  if (
    ruleId.includes('protein') ||
    ruleId.includes('calories') ||
    ruleId.includes('meal') ||
    ruleId.includes('snack') ||
    ruleId.includes('dinner')
  ) {
    return { to: '/macros', label: 'Log food' };
  }
  if (ruleId.includes('casein')) return { to: '/log/nutrition', label: 'Log PM protein' };
  if (
    ruleId.includes('caffeine') ||
    ruleId.includes('bedtime') ||
    ruleId.includes('wake') ||
    ruleId.includes('screen') ||
    ruleId.includes('sleep')
  ) {
    return { to: '/log/sleep', label: 'Log sleep' };
  }
  if (
    ruleId.includes('creatine') ||
    ruleId.includes('vitamin') ||
    ruleId.includes('magnesium') ||
    ruleId.includes('beta_alanine') ||
    ruleId.includes('omega3')
  ) {
    return { to: '/log/supplements', label: 'Log supplements' };
  }
  if (domain === 'training') return { to: '/training', label: 'Open workout' };
  if (domain === 'recovery') return { to: '/log/subjective', label: 'Log recovery' };
  return { to: '/log', label: 'Open log' };
}

export default function WeeklySummary() {
  const { user } = useAuth();
  const isDark = useIsDark();
  const [loading, setLoading] = useState(true);
  const [hasLoadedWeek, setHasLoadedWeek] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [weekLogs, setWeekLogs] = useState<DailyLog[]>([]);
  const [weekExercises, setWeekExercises] = useState<ExerciseLog[]>([]);
  const [prevLogs, setPrevLogs] = useState<DailyLog[]>([]);
  const [lifts, setLifts] = useState<LiftComparison | null>(null);
  const [trainingDays, setTrainingDays] = useState<ReadonlySet<string> | null>(null);
  const [storedRecs, setStoredRecs] = useState<Recommendation[]>([]);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissError, setDismissError] = useState<string | null>(null);
  // The week the state above was loaded for. Paging changes weekStart in the
  // same commit that still holds the previous week's data, and a failed load
  // never refreshes it, so every write must check this matches weekStart.
  const [loadedWeekStart, setLoadedWeekStart] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Trend zone: its own multi-week range, independent of the week pager below.
  const [rangeWeeks, setRangeWeeks] = useState<RangeWeeks>(4);
  const [rangeLoaded, setRangeLoaded] = useState(false);
  const [rangeWaitExpired, setRangeWaitExpired] = useState(false);
  const [rangeLogs, setRangeLogs] = useState<DailyLog[]>([]);
  const [buckets, setBuckets] = useState<WeekBucket[]>([]);
  const { profile, loaded: profileLoaded } = useProfile();
  const {
    supplements,
    loading: supplementsLoading,
    error: supplementsError,
  } = useSupplements();

  // 0 = the current Monday–Sunday window; positive values page back in time.
  const [weekOffset, setWeekOffset] = useState(0);
  const [lens, setLens] = useState<'week' | 'calendar' | 'body' | 'strength'>('week');
  const weekStartDate = subDays(startOfWeek(new Date(), { weekStartsOn: 1 }), weekOffset * 7);
  const weekStart = format(weekStartDate, 'yyyy-MM-dd');
  const weekEnd = format(addDays(weekStartDate, 6), 'yyyy-MM-dd');

  useEffect(() => {
    if (!user) return;
    let active = true;

    async function load(userId: string) {
      setLoading(true);
      setError(null);
      setDismissError(null);
      setLoadedWeekStart(null);
      try {
        const prevStart = format(subDays(weekStartDate, 7), 'yyyy-MM-dd');
        const prevEnd = format(subDays(weekStartDate, 1), 'yyyy-MM-dd');

        const [logs, priorLogs, weekRecs, routines, workouts] = await Promise.all([
          getLogsBetween(userId, weekStart, weekEnd),
          getLogsBetween(userId, prevStart, prevEnd),
          getRecommendationsBetween(userId, weekStart, weekEnd),
          getWeeklyRoutines(userId),
          getCompletedWorkoutsBetween(userId, prevStart, weekEnd),
        ]);
        const exercises = await getExerciseLogs(logs.map((l) => l.id));
        if (!active) return;

        setWeekLogs(logs);
        setWeekExercises(exercises);
        setPrevLogs(priorLogs);
        setLifts(compareLifts(workouts, weekStart));
        setTrainingDays(trainingDaysOf(routines));
        setStoredRecs(weekRecs);
        setDismissedIds(new Set());
        setLoadedWeekStart(weekStart);
      } catch (e) {
        if (!active) return;
        // Never leave the previous week's rows under this week's header.
        setWeekLogs([]);
        setWeekExercises([]);
        setPrevLogs([]);
        setLifts(null);
        setStoredRecs([]);
        setError(e instanceof Error ? e.message : 'Failed to load weekly summary');
      } finally {
        if (active) {
          setLoading(false);
          setHasLoadedWeek(true);
        }
      }
    }

    void load(user.id);
    return () => {
      active = false;
    };
    // weekStart pins the whole date window; the Date objects derive from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, weekStart, reloadKey]);

  const weekLoaded = !loading && loadedWeekStart === weekStart;

  const activeSupplementSlugs = useMemo(
    () => (supplementsError ? null : activeSlugSet(supplements)),
    [supplements, supplementsError],
  );
  const today = format(new Date(), 'yyyy-MM-dd');
  const scoring: WeekScoring = useMemo(
    () => ({ firstDay: firstScoredDay(weekStart, weekLogs, prevLogs), today, trainingDays, activeSupplementSlugs }),
    [weekStart, weekLogs, prevLogs, today, trainingDays, activeSupplementSlugs],
  );
  const areas: AreaScore[] = useMemo(
    () => computeAreaScores(weekLogs, profile, scoring),
    [weekLogs, profile, scoring],
  );
  const weekly: WeeklyDerived | null = useMemo(
    () =>
      weekLoaded
        ? computeWeeklyDerived(weekLogs, weekExercises, prevLogs, lifts, profile, scoring)
        : null,
    [weekLoaded, weekLogs, weekExercises, prevLogs, lifts, profile, scoring],
  );
  // Recommendations wait for the profile: evaluating against DEFAULT_TARGETS
  // first would flash advice computed for someone else.
  const recsReady = weekly !== null && !supplementsLoading && profileLoaded;
  const recs: Recommendation[] = useMemo(() => {
    if (!weekly || supplementsLoading || !profileLoaded) return [];
    return reconcileWeekRecommendations(weekLogs, storedRecs, weekly, profile, {
      today,
      activeSupplementSlugs,
    }).filter((rec) => !dismissedIds.has(rec.id));
  }, [
    weekLogs,
    storedRecs,
    weekly,
    profile,
    profileLoaded,
    supplementsLoading,
    activeSupplementSlugs,
    today,
    dismissedIds,
  ]);

  // Keep the weekly_summaries table in sync with what this page computed —
  // only from data loaded for the week being written.
  useEffect(() => {
    if (!user || !weekLoaded || loadedWeekStart !== weekStart) return;
    if (!profileLoaded || weekLogs.length === 0 || !weekly) return;
    // The score depends on which supplements are active.
    if (supplementsLoading || supplementsError) return;
    const pct = (key: string) => areas.find((a) => a.key === key)?.pct ?? null;
    const finishedDays = weekLogs.filter((l) => l.log_date < today);
    const proteins = finishedDays
      .map((l) => l.daily_protein_g)
      .filter((v): v is number => v !== null);
    const calories = finishedDays
      .map((l) => l.daily_calories)
      .filter((v): v is number => v !== null);
    const sleep = weekLogs
      .map((l) => l.sleep_quality)
      .filter((v): v is number => v !== null);
    upsertWeeklySummary({
      user_id: user.id,
      week_start: weekStart,
      training_compliance_pct: pct('training'),
      protein_avg_g: average(proteins),
      calories_avg: average(calories),
      casein_compliance_pct: pct('casein'),
      snack_3pm_compliance_pct: pct('3pm_snack'),
      caffeine_cutoff_pct: pct('caffeine'),
      sleep_quality_avg: average(sleep, 1),
      candy_cravings_total: weekLogs.reduce((sum, l) => sum + l.candy_cravings_today, 0),
      weight_change_lb: weekly.weekly_weight_change_lbs,
      waist_change_inches: weekly.waist_change_inches,
      compliance_pct: weekly.weekly_compliance_pct,
      weakest_area: weekly.weakest_area,
    }).catch(console.error);
  }, [
    user,
    weekLoaded,
    loadedWeekStart,
    profileLoaded,
    supplementsLoading,
    supplementsError,
    weekStart,
    weekLogs,
    today,
    areas,
    weekly,
  ]);

  // Cap how long the first week paint waits on the trend-range query, which
  // has no timeout of its own.
  useEffect(() => {
    if (!hasLoadedWeek || rangeLoaded) return;
    const timer = setTimeout(() => setRangeWaitExpired(true), RANGE_WAIT_CAP_MS);
    return () => clearTimeout(timer);
  }, [hasLoadedWeek, rangeLoaded]);

  // Trend range loads independently so changing it never refetches the week
  // detail below (and vice versa).
  useEffect(() => {
    if (!user) return;
    let active = true;
    const userId = user.id;
    const today = format(new Date(), 'yyyy-MM-dd');
    const start = rangeStart(today, rangeWeeks);

    async function loadRange() {
      try {
        const logs = await getLogsBetween(userId, start, today);
        const exercises = await getExerciseLogs(logs.map((log) => log.id));
        if (!active) return;
        setRangeLogs(logs);
        setBuckets(bucketWeeks(logs, exercises, today, rangeWeeks));
      } catch {
        // Trends are supplementary; the week detail still renders.
        if (active) {
          setRangeLogs([]);
          setBuckets([]);
        }
      } finally {
        if (active) setRangeLoaded(true);
      }
    }

    void loadRange();
    return () => {
      active = false;
    };
  }, [user, rangeWeeks]);

  const targets = resolveTargets(profile);
  const streak = useMemo(
    () => computeLoggingStreak(rangeLogs, format(new Date(), 'yyyy-MM-dd')),
    [rangeLogs],
  );
  const loggedDays = useMemo(() => daysLoggedInRange(rangeLogs), [rangeLogs]);

  const macroTrend = useMemo(
    () =>
      buckets.map((bucket) => ({
        label: bucket.label,
        calories: bucket.caloriesAvg,
        protein: bucket.proteinAvg,
      })),
    [buckets],
  );

  const volumeTrend = useMemo(
    () =>
      buckets.map((bucket) => ({
        label: bucket.label,
        sets: bucket.sets,
        volumeLb: bucket.volumeLb,
        trainingDays: bucket.trainingDays,
      })),
    [buckets],
  );

  const hasMacroTrend = macroTrend.some((point) => point.calories !== null);
  const hasVolumeTrend = volumeTrend.some((point) => point.sets > 0);

  const chartData = useMemo(
    () =>
      areas.map((area) => ({
        label: area.label,
        pct: area.pct ?? 0,
        logged: area.pct !== null,
        isWeakest: weekly?.weakest_area === area.key,
      })),
    [areas, weekly],
  );

  // Body composition follows the trend range, not the paged week.
  const weightTrend = useMemo(
    () =>
      rangeLogs
        .filter((l) => l.weekly_weight_lb !== null)
        .map((l) => ({
          date: format(new Date(`${l.log_date}T00:00:00`), 'M/d'),
          weight: l.weekly_weight_lb as number,
          waist: l.weekly_waist_inches,
        })),
    [rangeLogs],
  );

  const priority = weekly && profileLoaded ? weeklyPriorityMessage(weekly, profile) : null;
  const onTrack = weekly?.weakest_area === 'on_track';

  async function handleDismiss(rec: Recommendation) {
    setDismissError(null);
    setDismissedIds((current) => {
      const next = new Set(current);
      next.add(rec.id);
      return next;
    });
    if (!user) return;
    try {
      if (rec.id.startsWith('live:')) {
        // Re-derived only: store the dismissal so it survives a reload.
        await dismissLiveRecommendation({
          userId: user.id,
          logDate: rec.log_date,
          ruleId: rec.rule_id,
          message: rec.message,
          severity: rec.severity,
        });
      } else {
        await dismissRecommendation(rec.id);
      }
    } catch (e) {
      console.error(e);
      // Not stored, so it would come back on reload: show it again now.
      setDismissedIds((current) => {
        const next = new Set(current);
        next.delete(rec.id);
        return next;
      });
      setDismissError('Could not dismiss that recommendation. Check your connection and try again.');
    }
  }

  const tooltipStyle = {
    background: isDark ? '#0f172a' : '#ffffff',
    border: `1px solid ${isDark ? CHART.gridDark : CHART.gridLight}`,
    borderRadius: 8,
    fontSize: 12,
  };

  const weekPager = (
    <div className="mb-4 flex items-center justify-between gap-1 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-700/60 dark:bg-slate-800">
      <button
        type="button"
        onClick={() => setWeekOffset((offset) => offset + 1)}
        aria-label="Previous week"
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>
      <span className="min-w-0 text-center text-sm font-semibold tabular-nums">
        {format(weekStartDate, 'MMM d')} – {format(addDays(weekStartDate, 6), 'MMM d')}
        {weekOffset === 0 && (
          <span className="ml-2 inline-block rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-500 dark:bg-slate-700 dark:text-slate-300">
            This week
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={() => setWeekOffset((offset) => Math.max(0, offset - 1))}
        disabled={weekOffset === 0}
        aria-label="Next week"
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
      >
        <ChevronRight className="h-5 w-5" />
      </button>
    </div>
  );

  const rangePicker = (
    <div
      className="mb-4 flex gap-1 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-700/60 dark:bg-slate-800"
      role="group"
      aria-label="Trend range"
    >
      {RANGE_WEEKS.map((weeks) => (
        <button
          key={weeks}
          type="button"
          onClick={() => setRangeWeeks(weeks)}
          aria-pressed={rangeWeeks === weeks}
          className={`min-h-11 flex-1 rounded-lg text-sm font-semibold transition-colors ${
            rangeWeeks === weeks
              ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900'
              : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700'
          }`}
        >
          {weeks} weeks
        </button>
      ))}
    </div>
  );

  const trendZone = (
    <>
      {rangePicker}

      <section className="card mb-4" aria-label="Consistency">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="text-stat-sm font-bold tabular-nums">
              {streak}
              <span className="ml-1 text-sm font-semibold text-slate-500 dark:text-slate-400">
                day{streak === 1 ? '' : 's'}
              </span>
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">Current streak</p>
          </div>
          <div>
            <p className="text-stat-sm font-bold tabular-nums">{loggedDays}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Days logged in {rangeWeeks} weeks
            </p>
          </div>
        </div>
      </section>

      {(weightTrend.length >= 2 || hasMacroTrend || hasVolumeTrend) && (
        <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
      {weightTrend.length >= 2 && (
        <section className="card min-w-0" aria-label="Weight trend">
          <h2 className="section-title">Weight</h2>
          <div className="h-40">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={weightTrend} margin={{ top: 6, right: 4, bottom: 0, left: -18 }}>
                <XAxis
                  dataKey="date"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                />
                <YAxis
                  domain={['dataMin - 2', 'dataMax + 2']}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                  tickFormatter={(v: number) => `${Math.round(v)}`}
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  labelStyle={{ color: CHART.textMuted }}
                  itemStyle={{ color: isDark ? '#f1f5f9' : '#0f172a' }}
                  formatter={(value: number) => [`${value} lb`, 'Weight']}
                />
                <Line
                  type="monotone"
                  dataKey="weight"
                  stroke={CHART.primary}
                  strokeWidth={2}
                  dot={{ r: 3 }}
                  activeDot={{ r: 4 }}
                />
                {profile?.goal_weight_lb != null && (
                  <ReferenceLine
                    y={profile.goal_weight_lb}
                    stroke={CHART.textMuted}
                    strokeDasharray="4 4"
                    label="Goal"
                  />
                )}
              </LineChart>
            </ResponsiveContainer>
          </div>
          {weightTrend.some((point) => point.waist !== null) && (
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Latest waist:{' '}
              {[...weightTrend].reverse().find((point) => point.waist !== null)?.waist} in
            </p>
          )}
        </section>
      )}

      {hasMacroTrend && (
        <section className="card min-w-0" aria-label="Macro adherence trend">
          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <h2 className="section-title mb-0">Macro adherence</h2>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Target {targets.calories.toLocaleString()} kcal · {targets.proteinG}g
            </span>
          </div>
          <div className="h-40">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={macroTrend} margin={{ top: 6, right: 4, bottom: 0, left: -22 }}>
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                />
                <YAxis
                  yAxisId="cal"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                  domain={['dataMin - 200', 'dataMax + 200']}
                />
                <YAxis yAxisId="pro" hide domain={['dataMin - 40', 'dataMax + 40']} />
                <Tooltip
                  contentStyle={tooltipStyle}
                  labelStyle={{ color: CHART.textMuted }}
                  itemStyle={{ color: isDark ? '#f1f5f9' : '#0f172a' }}
                  formatter={(value: number, name: string) => [
                    name === 'calories' ? `${value} kcal` : `${value} g`,
                    name === 'calories' ? 'Calories avg' : 'Protein avg',
                  ]}
                />
                <ReferenceLine
                  yAxisId="cal"
                  y={targets.calories}
                  stroke={CHART.textMuted}
                  strokeDasharray="4 4"
                />
                <Line
                  yAxisId="cal"
                  type="monotone"
                  dataKey="calories"
                  stroke={CHART.primary}
                  strokeWidth={2}
                  dot={{ r: 3 }}
                  connectNulls
                />
                <Line
                  yAxisId="pro"
                  type="monotone"
                  dataKey="protein"
                  stroke={CHART.secondary}
                  strokeWidth={2}
                  dot={{ r: 3 }}
                  connectNulls
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: CHART.primary }} />
              Calories
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: CHART.secondary }} />
              Protein
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-px w-4" style={{ background: CHART.textMuted }} />
              Calorie target
            </span>
          </div>
        </section>
      )}

      {hasVolumeTrend && (
        <section className="card min-w-0" aria-label="Training volume trend">
          <h2 className="section-title">Training volume</h2>
          <div className="h-40">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={volumeTrend} margin={{ top: 6, right: 4, bottom: 0, left: -22 }}>
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: CHART.textMuted, fontSize: 11 }}
                />
                <Tooltip
                  cursor={{ fill: isDark ? '#33415555' : '#e2e8f055' }}
                  contentStyle={tooltipStyle}
                  labelStyle={{ color: CHART.textMuted }}
                  itemStyle={{ color: isDark ? '#f1f5f9' : '#0f172a' }}
                  formatter={(value: number, _name, entry) => [
                    `${value} sets · ${entry.payload.volumeLb.toLocaleString()} lb · ${
                      entry.payload.trainingDays
                    } session${entry.payload.trainingDays === 1 ? '' : 's'}`,
                    'Week',
                  ]}
                />
                <Bar dataKey="sets" fill={CHART.primary} radius={[6, 6, 0, 0]} maxBarSize={28} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            Completed sets per week. Tap a bar for tonnage and sessions.
          </p>
        </section>
      )}
        </div>
      )}
    </>
  );

  const lensBar = (
    <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Progress lenses">
      {(['week', 'calendar', 'body', 'strength'] as const).map((item) => (
        <button
          key={item}
          type="button"
          role="tab"
          aria-selected={lens === item}
          className={`min-h-11 rounded-xl px-3 text-sm font-semibold capitalize ${lens === item ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : 'text-slate-500 dark:text-slate-400'}`}
          onClick={() => setLens(item)}
        >
          {item === 'strength' ? 'Insights' : item}
        </button>
      ))}
    </div>
  );

  // Calendar, Body and Insights load their own data; only the week lens waits.
  if (lens !== 'week') {
    return (
      <div>
        <PageHeader title="Progress" />
        {lensBar}
        <Suspense fallback={<SkeletonCard label="Loading progress" lines={['w-1/3', 'w-full', 'w-2/3']} />}>
          <ProgressSurfaces lens={lens} />
        </Suspense>
      </div>
    );
  }

  // Wait for the first week query and (up to RANGE_WAIT_CAP_MS) the first
  // trend-range query before mounting Week detail below the trend zone —
  // otherwise late-arriving trend charts insert ~500px above Compliance and
  // cause a large layout shift. Past the cap, a reserved-height placeholder
  // holds the trend zone's space so a slow range query cannot block the page.
  const weekLensLoading = !hasLoadedWeek || (!rangeLoaded && !rangeWaitExpired);

  if (weekLensLoading) {
    return (
      <div>
        <PageHeader title="Progress" />
        {lensBar}
        {rangePicker}
        <div className="space-y-4">
          <SkeletonCard
            label="Loading consistency and trends"
            lines={['w-1/3', 'w-full', 'w-2/3']}
          />
          <SkeletonCard
            label="Crunching the week's numbers"
            lines={['w-1/3', 'w-full', 'w-full', 'w-2/3']}
          />
        </div>
      </div>
    );
  }

  const trendSlot = rangeLoaded ? (
    trendZone
  ) : (
    <>
      {rangePicker}
      {/* Sized like Consistency plus one row of trend charts. */}
      <SkeletonCard
        label="Loading trends"
        lines={['w-1/3', 'w-full', 'w-2/3', 'w-full', 'w-1/2']}
        className="mb-4 min-h-[360px]"
      />
    </>
  );

  if (loading) {
    return (
      <div>
        <PageHeader title="Progress" />
        {lensBar}
        {trendSlot}
        <h2 className="section-title">Week detail</h2>
        {weekPager}
        <div className="min-h-[280px]">
          <SkeletonCard
            label="Crunching the week's numbers"
            lines={['w-1/3', 'w-full', 'w-full', 'w-2/3']}
          />
        </div>
      </div>
    );
  }

  if (error) {
    // A failed week load shows the error with Retry — never the empty state
    // or "no recommendations", which would claim nothing was logged.
    return (
      <div>
        <PageHeader title="Progress" />
        {lensBar}
        {trendSlot}
        <h2 className="section-title">Week detail</h2>
        {weekPager}
        <div className="card mb-4">
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
          <button
            type="button"
            onClick={() => setReloadKey((key) => key + 1)}
            className="btn-primary"
          >
            <RefreshCw className="h-4 w-4" aria-hidden />
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Progress" />
      {lensBar}
      {trendSlot}

      <h2 className="section-title">Week detail</h2>
      {weekPager}

      {weekLogs.length === 0 ? (
        <div className="card mb-4 text-sm text-slate-600 dark:text-slate-300">
          <p className="mb-3">
            Nothing logged {weekOffset === 0 ? 'this week yet' : 'that week'}. Compliance and
            trends appear once a day is logged.
          </p>
          <div className="flex gap-2">
            <Link
              to="/macros"
              className="flex-1 rounded-xl bg-emerald-700 py-2.5 text-center text-sm font-semibold text-white transition-colors hover:bg-emerald-800"
            >
              Log a meal
            </Link>
            <Link
              to="/training"
              className="flex-1 rounded-xl border border-slate-300 py-2.5 text-center text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              Log training
            </Link>
          </div>
        </div>
      ) : (
        <>
          <section className="card mb-4" aria-label="Compliance by domain">
            <div className="mb-1 flex items-baseline justify-between">
              <h2 className="section-title mb-0">Compliance</h2>
              {weekly?.weekly_compliance_pct !== null && weekly !== null && (
                <span className="text-sm font-semibold">{weekly.weekly_compliance_pct}%</span>
              )}
            </div>
            <div style={{ height: chartData.length * 34 + 24 }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={chartData}
                  layout="vertical"
                  margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
                >
                  <XAxis type="number" domain={[0, 100]} hide />
                  <YAxis
                    type="category"
                    dataKey="label"
                    width={98}
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: CHART.textMuted, fontSize: 11 }}
                  />
                  <Tooltip
                    cursor={{ fill: isDark ? '#33415555' : '#e2e8f055' }}
                    contentStyle={tooltipStyle}
                    labelStyle={{ color: CHART.textMuted }}
                    itemStyle={{ color: isDark ? '#f1f5f9' : '#0f172a' }}
                    formatter={(value: number, _name, entry) => [
                      entry.payload.logged ? `${value}%` : 'No data yet',
                      'Compliance',
                    ]}
                  />
                  <Bar dataKey="pct" radius={[0, 6, 6, 0]} barSize={16} background={{ fill: isDark ? '#334155' : '#e2e8f0', radius: 6 }}>
                    {chartData.map((entry) => (
                      <Cell
                        key={entry.label}
                        fill={
                          !entry.logged
                            ? CHART.textMuted
                            : entry.isWeakest
                              ? WEAKEST_BAR_COLOR
                              : CHART.primary
                        }
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </section>

          {priority && (
            <section
              className={`card mb-4 flex items-start gap-3 border-l-4 ${
                onTrack ? 'border-l-emerald-500' : 'border-l-amber-500'
              }`}
              aria-label="This week's priority"
            >
              {onTrack ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" aria-hidden />
              ) : (
                <Target className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" aria-hidden />
              )}
              <div className="min-w-0">
                <p className="mb-0.5 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Top priority
                </p>
                <p className="text-sm leading-snug text-slate-700 dark:text-slate-200">{priority}</p>
              </div>
            </section>
          )}

          {(weekly?.weekly_weight_change_lbs !== null || weekly?.waist_change_inches !== null) &&
            weekly !== null && (
              <section className="card mb-4" aria-label="Weekly change">
                <h2 className="section-title">Change vs last week</h2>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <p className="text-lg font-bold">
                      {weekly.weekly_weight_change_lbs === null
                        ? '—'
                        : `${weekly.weekly_weight_change_lbs > 0 ? '+' : ''}${weekly.weekly_weight_change_lbs} lb`}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Weight</p>
                  </div>
                  <div>
                    <p className="text-lg font-bold">
                      {weekly.waist_change_inches === null
                        ? '—'
                        : `${weekly.waist_change_inches > 0 ? '+' : ''}${weekly.waist_change_inches} in`}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Waist</p>
                  </div>
                </div>
              </section>
            )}
        </>
      )}

      {!error && (
      <section className="mb-4" aria-label="This week's recommendations">
        <h2 className="section-title">Recommendations</h2>
        {dismissError && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {dismissError}
          </p>
        )}
        {!recsReady ? (
          <SkeletonCard label="Evaluating this week's recommendations" lines={['w-2/3', 'w-full']} />
        ) : recs.length === 0 ? (
          <div className="card flex items-center gap-3">
            <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-500" aria-hidden />
            <p className="text-sm text-slate-600 dark:text-slate-300">
              No open recommendations this week.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {recs.map((rec) => {
              const rule = getRuleById(rec.rule_id);
              const action = recommendationAction(rec.rule_id, rule?.domain);
              return (
                <RecommendationCard
                  key={rec.id}
                  severity={rec.severity}
                  message={rec.message}
                  domain={rule?.domain}
                  actionTo={action.to}
                  actionLabel={action.label}
                  evidence={rule?.evidence}
                  onDismiss={() => void handleDismiss(rec)}
                />
              );
            })}
          </div>
        )}
      </section>
      )}

    </div>
  );
}

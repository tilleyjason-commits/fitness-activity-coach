import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { addDays, format, parseISO, subDays } from 'date-fns';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { useDailyLog } from '~/hooks/useDailyLog';
import {
  calculateMacros,
  calculatePhotoMacros,
  deleteMeal,
  getDailyLog,
  getMealFoods,
  getMealLogs,
  getRecentMeals,
  saveMeal,
  upsertDailyLog,
  type RecentMeal,
} from '~/lib/db';
import {
  dequeueMealSave,
  flushMealSaveQueue,
  getPendingMealSaves,
  hasPendingMealSaves,
  overlayQueuedMeals,
  runExclusiveMealSlot,
  saveMealWithOfflineQueue,
  type QueuedMealSave,
} from '~/lib/meal-offline-queue';
import { MEAL_SLOTS, getMealSlotTimes, resolveMealTiming, resolveTargets } from '~/lib/constants';
import {
  addFavorite,
  getFavoritesForSlot,
  removeFavorite,
  type MealFavorite,
} from '~/lib/meal-favorites';
import {
  friendlyErrorMessage,
  isBrowserOffline,
  logTechnicalError,
} from '~/lib/user-errors';
import type { MealFood, MealLog, MealSlot } from '~/lib/types';
import { PageHeader } from '~/components/PageHeader';
import { MealCard, type MealSaveInput, type QuickAddOption } from '~/components/MealCard';
import { DayMacroSummary } from '~/components/DayMacroSummary';
import { SkeletonCard } from '~/components/Skeleton';

const MAX_RECENTS_PER_SLOT = 3;

function mealLabel(log: MealLog, foods: MealFood[]): string {
  if (log.raw_input?.trim()) return log.raw_input;
  // Stable across reads even when several food rows share a creation timestamp.
  return [...new Set(foods.map((food) => food.food_name.trim()).filter(Boolean))].sort().join(' + ');
}

/** Most recent distinct meals per slot (by label), newest first. */
function groupRecentsBySlot(recent: RecentMeal[]): Record<MealSlot, QuickAddOption[]> {
  const bySlot = {} as Record<MealSlot, QuickAddOption[]>;
  for (const slot of MEAL_SLOTS) bySlot[slot] = [];
  for (const { log, foods } of recent) {
    const label = mealLabel(log, foods).trim();
    if (!label || foods.length === 0) continue;
    const forSlot = bySlot[log.meal_slot];
    if (forSlot.length >= MAX_RECENTS_PER_SLOT) continue;
    if (forSlot.some((r) => r.label === label)) continue;
    forSlot.push({
      label,
      mealTime: log.meal_time,
      foods: foods.map((f) => ({
        food_name: f.food_name,
        quantity: f.quantity,
        unit: f.unit,
        calories: f.calories,
        protein_g: f.protein_g,
        carbs_g: f.carbs_g,
        fat_g: f.fat_g,
        confidence: f.confidence,
      })),
    });
  }
  return bySlot;
}

/** AI-powered per-meal macro tracker: the canonical MEAL_SLOTS summing into daily_logs. */
export default function MacroTrackerPage() {
  const { user } = useAuth();
  const userId = user?.id;
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const {
    log,
    loading,
    error: dailyLogError,
    loadError: dailyLogLoadError,
    reload,
  } = useDailyLog(date);
  const { profile } = useProfile();

  const [serverMealLogs, setServerMealLogs] = useState<MealLog[]>([]);
  const [serverMealFoods, setServerMealFoods] = useState<MealFood[]>([]);
  const [pendingMeals, setPendingMeals] = useState<QueuedMealSave[]>(() =>
    userId ? getPendingMealSaves(userId) : [],
  );
  const [mealsLoading, setMealsLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [recentsBySlot, setRecentsBySlot] = useState<Record<MealSlot, QuickAddOption[]>>(
    () => groupRecentsBySlot([]),
  );
  const [favoritesBySlot, setFavoritesBySlot] = useState<Record<MealSlot, MealFavorite[]>>(
    () => ({}) as Record<MealSlot, MealFavorite[]>,
  );

  // Generation counter + latest refs prevent stale closures or earlier reads
  // from painting over a newer save, flush, user switch, or date change.
  const mealsGenRef = useRef(0);
  const activeUserRef = useRef<string | undefined>(userId);
  activeUserRef.current = userId;
  const activeDateRef = useRef(date);
  activeDateRef.current = date;
  const dailyLogId = log?.id ?? null;
  const dailyLogIdRef = useRef<string | null>(dailyLogId);
  dailyLogIdRef.current = dailyLogId;
  const serverLogsRef = useRef<MealLog[]>(serverMealLogs);
  serverLogsRef.current = serverMealLogs;

  // Keep queued overlay synced whenever the active user or date changes.
  useEffect(() => {
    setPendingMeals(userId ? getPendingMealSaves(userId) : []);
  }, [userId, date]);

  // Recents span every logged day (not just the selected one), so they only
  // need to load once per visit — a slot-scoped "quick add" list, not a
  // per-date view. Depends on user.id (not the user object) so a caller
  // whose auth value is a fresh object every render — the real AuthContext
  // memoizes it, but this must not assume every consumer does — can't turn
  // this into a fetch-loop: groupRecentsBySlot always returns a new object
  // reference, so an object-identity dependency would never stop re-firing.
  useEffect(() => {
    if (!userId) return;
    getRecentMeals()
      .then((recent) => setRecentsBySlot(groupRecentsBySlot(recent)))
      .catch(() => setRecentsBySlot(groupRecentsBySlot([])));
  }, [userId]);

  // Favorites are local-only (see meal-favorites.ts) — read once per user,
  // then kept in sync locally on toggle without re-reading localStorage.
  useEffect(() => {
    if (!userId) return;
    const bySlot = {} as Record<MealSlot, MealFavorite[]>;
    for (const slot of MEAL_SLOTS) bySlot[slot] = getFavoritesForSlot(userId, slot);
    setFavoritesBySlot(bySlot);
  }, [userId]);

  const targets = resolveTargets(profile);
  const slotTimes = getMealSlotTimes(resolveMealTiming(profile));

  const loadMeals = useCallback(
    async (targetDailyLogId: string | null, options?: { silent?: boolean }) => {
      const gen = ++mealsGenRef.current;
      const scopeUser = activeUserRef.current;
      const scopeDate = activeDateRef.current;
      const isCurrent = () =>
        gen === mealsGenRef.current &&
        activeUserRef.current === scopeUser &&
        activeDateRef.current === scopeDate;

      if (!targetDailyLogId) {
        if (isCurrent()) {
          setServerMealLogs([]);
          setServerMealFoods([]);
          setPageError(null);
          setMealsLoading(false);
        }
        return;
      }
      if (!options?.silent) setMealsLoading(true);
      setPageError(null);
      try {
        const logs = await getMealLogs(targetDailyLogId);
        const foods = await getMealFoods(logs.map((m) => m.id));
        if (!isCurrent()) return;
        setServerMealLogs(logs);
        setServerMealFoods(foods);
      } catch (e) {
        if (!isCurrent()) return;
        logTechnicalError('meals-load', e);
        setPageError(friendlyErrorMessage(e, 'load'));
      } finally {
        if (isCurrent()) setMealsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadMeals(dailyLogId);
  }, [dailyLogId, date, loadMeals]);

  /**
   * The daily_logs row is created lazily on the first meal save. Resolves
   * any date, not just the one currently viewed — the offline queue can
   * flush a save for an earlier day than whatever is on screen right now.
   */
  const ensureDailyLogIdFor = useCallback(
    (scopeUser: string) =>
      async (forDate: string): Promise<string> => {
        if (!scopeUser) throw new Error('Not signed in.');
        if (
          scopeUser === activeUserRef.current &&
          forDate === activeDateRef.current &&
          dailyLogIdRef.current
        ) {
          return dailyLogIdRef.current;
        }
        const existing = await getDailyLog(scopeUser, forDate);
        if (existing) return existing.id;
        const created = await upsertDailyLog(
          {
            user_id: scopeUser,
            log_date: forDate,
            day_of_week: format(parseISO(forDate), 'EEEE'),
          },
          scopeUser,
        );
        if (scopeUser === activeUserRef.current && forDate === activeDateRef.current) {
          void reload({ silent: true });
        }
        return created.id;
      },
    [reload],
  );

  const triggerFlush = useCallback(
    async (force = false): Promise<void> => {
      const scopeUser = activeUserRef.current;
      if (!scopeUser || !hasPendingMealSaves(scopeUser)) return;
      if (!force && isBrowserOffline()) return;

      const ensureId = ensureDailyLogIdFor(scopeUser);
      const boundSave = (dlId: string, slot: MealSlot, input: MealSaveInput) =>
        saveMeal(dlId, slot, input, scopeUser);

      const result = await flushMealSaveQueue(scopeUser, ensureId, boundSave);
      if (activeUserRef.current !== scopeUser) return;

      const currentDate = activeDateRef.current;
      if (result.flushedDates.includes(currentDate)) {
        // Invalidate any pre-flush server read still in flight so it can never
        // overwrite the freshly flushed meal.
        mealsGenRef.current += 1;
        try {
          let targetId = dailyLogIdRef.current;
          if (!targetId) {
            try {
              targetId = (await getDailyLog(scopeUser, currentDate))?.id ?? null;
            } catch {
              targetId = null;
            }
          }
          if (activeUserRef.current === scopeUser && activeDateRef.current === currentDate) {
            await Promise.all([loadMeals(targetId, { silent: true }), reload({ silent: true })]);
          }
        } finally {
          if (activeUserRef.current === scopeUser) {
            setPendingMeals(getPendingMealSaves(scopeUser));
          }
        }
      } else {
        setPendingMeals(getPendingMealSaves(scopeUser));
      }
    },
    [ensureDailyLogIdFor, loadMeals, reload],
  );

  // Drain any queued meal saves on mount, reconnect, window focus, and tab resume.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    void triggerFlush(false);

    const handleOnline = () => {
      if (!cancelled) void triggerFlush(true);
    };
    const handleFocus = () => {
      if (!cancelled) void triggerFlush(false);
    };
    const handleVisibility = () => {
      if (!cancelled && document.visibilityState === 'visible') {
        void triggerFlush(false);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [userId, triggerFlush]);

  async function handleSave(slot: MealSlot, input: MealSaveInput): Promise<void> {
    const scopeUser = userId;
    const scopeDate = date;
    if (!scopeUser) return;

    mealsGenRef.current += 1;
    const ensureId = ensureDailyLogIdFor(scopeUser);
    const boundSave = (dlId: string, mealSlot: MealSlot, data: MealSaveInput) =>
      saveMeal(dlId, mealSlot, data, scopeUser);

    try {
      // One transactional round trip: meal log + foods + daily totals (RPC).
      await saveMealWithOfflineQueue(scopeUser, scopeDate, slot, input, ensureId, boundSave);
      if (activeUserRef.current !== scopeUser) return;
      const pendingNow = getPendingMealSaves(scopeUser);
      setPendingMeals(pendingNow);
      const stillPendingThisSlot = pendingNow.some(
        (item) => item.date === scopeDate && item.slot === slot,
      );
      if (!stillPendingThisSlot && activeDateRef.current === scopeDate) {
        const resolvedId = await ensureId(scopeDate);
        await Promise.all([loadMeals(resolvedId, { silent: true }), reload({ silent: true })]);
      }
    } catch (err) {
      logTechnicalError('meal-save', err);
      const pendingNow = getPendingMealSaves(scopeUser);
      if (activeUserRef.current === scopeUser) {
        setPendingMeals(pendingNow);
      }
      const queuedForSlot = pendingNow.some(
        (item) => item.date === scopeDate && item.slot === slot,
      );
      if (queuedForSlot) {
        // Safely queued on-device: let MealCard display the queued meal with a
        // plain "will sync" status instead of a failure error alert.
        return;
      }
      throw new Error(friendlyErrorMessage(err, 'save'));
    }
  }

  async function handleClear(slot: MealSlot): Promise<void> {
    const scopeUser = userId;
    const scopeDate = date;
    if (!scopeUser) return;

    mealsGenRef.current += 1;
    let deletedOnServer = false;
    let resolvedDailyLogId = dailyLogIdRef.current;

    try {
      await runExclusiveMealSlot(scopeUser, scopeDate, slot, async () => {
        // Wait out any in-flight save before deciding whether the slot exists on
        // the server: a flush may have just synced a previously queued-only meal.
        const stillQueued = getPendingMealSaves(scopeUser).some(
          (item) => item.date === scopeDate && item.slot === slot,
        );
        const hasServerRow = serverLogsRef.current.some((m) => m.meal_slot === slot);
        const queuedOnly = stillQueued && !hasServerRow;

        if (!queuedOnly) {
          if (!resolvedDailyLogId) {
            resolvedDailyLogId = (await getDailyLog(scopeUser, scopeDate))?.id ?? null;
          }
          if (resolvedDailyLogId) {
            await deleteMeal(resolvedDailyLogId, slot);
            deletedOnServer = true;
          }
        }
        // Dequeue only after the server delete succeeds (or when queued-only).
        dequeueMealSave(scopeUser, scopeDate, slot);
      });
    } catch (err) {
      logTechnicalError('meal-clear', err);
      throw new Error(friendlyErrorMessage(err, 'clear'));
    }

    if (activeUserRef.current !== scopeUser) return;
    setPendingMeals(getPendingMealSaves(scopeUser));
    if (deletedOnServer && resolvedDailyLogId && activeDateRef.current === scopeDate) {
      await Promise.all([loadMeals(resolvedDailyLogId, { silent: true }), reload({ silent: true })]);
    }
  }

  function handleRetryLoad() {
    setPageError(null);
    void reload();
    if (dailyLogIdRef.current) {
      void loadMeals(dailyLogIdRef.current);
    }
    if (userId && hasPendingMealSaves(userId)) {
      void triggerFlush(true);
    }
  }

  /** Add/remove the currently saved meal for this slot from local favorites. */
  function handleToggleFavorite(slot: MealSlot, mealLog: MealLog, foods: MealFood[]) {
    const label = mealLabel(mealLog, foods);
    if (!user || !label) return;
    const uid = user.id;
    const existing = favoritesBySlot[slot] ?? [];
    const match = existing.find((f) => f.label === label);
    if (match) {
      removeFavorite(uid, match.id);
      setFavoritesBySlot((prev) => ({
        ...prev,
        [slot]: (prev[slot] ?? []).filter((f) => f.id !== match.id),
      }));
      return;
    }
    const created = addFavorite(uid, {
      slot,
      label,
      mealTime: mealLog.meal_time,
      foods: foods.map((f) => ({
        food_name: f.food_name,
        quantity: f.quantity,
        unit: f.unit,
        calories: f.calories,
        protein_g: f.protein_g,
        carbs_g: f.carbs_g,
        fat_g: f.fat_g,
        confidence: f.confidence,
      })),
    });
    setFavoritesBySlot((prev) => ({ ...prev, [slot]: [...(prev[slot] ?? []), created] }));
  }

  const { mealLogs, mealFoods, pendingBySlot } = useMemo(
    () => overlayQueuedMeals(serverMealLogs, serverMealFoods, pendingMeals, date),
    [serverMealLogs, serverMealFoods, pendingMeals, date],
  );

  const dayTotals = mealLogs.reduce(
    (acc, meal) => ({
      calories: acc.calories + (meal.total_calories ?? 0),
      protein: acc.protein + Number(meal.total_protein_g ?? 0),
      carbs: acc.carbs + Number(meal.total_carbs_g ?? 0),
      fat: acc.fat + Number(meal.total_fat_g ?? 0),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );

  const mealBySlot = new Map(mealLogs.map((m) => [m.meal_slot, m]));
  const foodsByMealId = new Map<string, MealFood[]>();
  for (const food of mealFoods) {
    const list = foodsByMealId.get(food.meal_log_id) ?? [];
    list.push(food);
    foodsByMealId.set(food.meal_log_id, list);
  }

  const loadError = pageError ?? dailyLogLoadError ?? dailyLogError;
  const today = format(new Date(), 'yyyy-MM-dd');
  const isToday = date === today;
  const selectedDate = new Date(`${date}T00:00:00`);

  return (
    <div>
      <PageHeader
        title={`Meals · ${format(selectedDate, 'EEE, MMM d')}`}
        subtitle="Describe a meal — AI fills in the macros"
        backTo="/log"
      />

      {/* One-handed day pager; the calendar input stays for bigger jumps. */}
      <div className="mb-4 flex items-center gap-2">
        <button
          type="button"
          onClick={() => setDate(format(subDays(selectedDate, 1), 'yyyy-MM-dd'))}
          aria-label="Previous day"
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:border-slate-700/60 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        <div className="relative min-w-0 flex-1">
          <label htmlFor="macro-date" className="sr-only">
            Date
          </label>
          <input
            id="macro-date"
            type="date"
            value={date}
            max={today}
            onChange={(e) => {
              const next = e.target.value;
              if (next && next <= today) setDate(next);
            }}
            className="field"
          />
          {isToday && (
            <span className="pointer-events-none absolute right-10 top-1/2 -translate-y-1/2 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              Today
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDate(format(addDays(selectedDate, 1), 'yyyy-MM-dd'))}
          disabled={isToday}
          aria-label="Next day"
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700/60 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
        >
          <ChevronRight className="h-5 w-5" />
        </button>
      </div>

      {loadError && !loading && !mealsLoading && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 dark:border-red-500/40 dark:bg-red-900/20"
        >
          <p className="text-sm text-red-600 dark:text-red-400">{loadError}</p>
          <button
            type="button"
            onClick={handleRetryLoad}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-red-100 px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-200 dark:bg-red-900/40 dark:text-red-300 dark:hover:bg-red-900/60"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            Retry
          </button>
        </div>
      )}

      {loading || mealsLoading ? (
        <div className="grid gap-3 lg:grid-cols-2" role="status" aria-live="polite" aria-label="Loading meals">
          {[0, 1, 2, 3].map((i) => (
            <SkeletonCard key={i} label="Loading meal slot" lines={['w-1/3', 'w-2/3']} />
          ))}
        </div>
      ) : (
        <>
          <div className="lg:grid lg:grid-cols-2 lg:items-start lg:gap-4">
          {MEAL_SLOTS.map((slot) => {
            const mealLog = mealBySlot.get(slot) ?? null;
            const slotFoods = mealLog ? (foodsByMealId.get(mealLog.id) ?? []) : [];
            const slotFavorites = favoritesBySlot[slot] ?? [];
            const label = mealLog ? mealLabel(mealLog, slotFoods) : null;
            const queued = pendingBySlot.get(slot);
            const pendingSync = queued
              ? {
                  message: friendlyErrorMessage(queued.lastError ?? 'offline', 'save-queued'),
                  onRetry: () => void triggerFlush(true),
                }
              : null;
            return (
              <MealCard
                key={`${user?.id}-${date}-${slot}`}
                slot={slot}
                mealLog={mealLog}
                foods={slotFoods}
                slotTimes={slotTimes}
                onCalculate={calculateMacros}
                onCalculatePhoto={user ? (photo, mealSlot, signal) => (
                  calculatePhotoMacros(photo, mealSlot, user.id, signal)
                ) : undefined}
                onSave={handleSave}
                onClear={handleClear}
                favorites={slotFavorites}
                recents={recentsBySlot[slot] ?? []}
                isFavorited={slotFavorites.some((f) => f.label === label)}
                onToggleFavorite={
                  mealLog && label ? () => handleToggleFavorite(slot, mealLog, slotFoods) : undefined
                }
                pendingSync={pendingSync}
              />
            );
          })}

          </div>

          <DayMacroSummary
            calories={dayTotals.calories}
            protein={dayTotals.protein}
            carbs={dayTotals.carbs}
            fat={dayTotals.fat}
            targets={targets}
          />
        </>
      )}
    </div>
  );
}

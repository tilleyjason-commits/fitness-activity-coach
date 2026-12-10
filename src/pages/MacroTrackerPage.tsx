import { useCallback, useEffect, useState } from 'react';
import { addDays, format, parseISO, subDays } from 'date-fns';
import { ChevronLeft, ChevronRight } from 'lucide-react';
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
  hasPendingMealSaves,
  runExclusiveMealSlot,
  saveMealWithOfflineQueue,
} from '~/lib/meal-offline-queue';
import { MEAL_SLOTS, getMealSlotTimes, resolveMealTiming, resolveTargets } from '~/lib/constants';
import {
  addFavorite,
  getFavoritesForSlot,
  removeFavorite,
  type MealFavorite,
} from '~/lib/meal-favorites';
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
  const { log, loading, reload } = useDailyLog(date);
  const { profile } = useProfile();

  const [mealLogs, setMealLogs] = useState<MealLog[]>([]);
  const [mealFoods, setMealFoods] = useState<MealFood[]>([]);
  const [mealsLoading, setMealsLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [recentsBySlot, setRecentsBySlot] = useState<Record<MealSlot, QuickAddOption[]>>(
    () => groupRecentsBySlot([]),
  );
  const [favoritesBySlot, setFavoritesBySlot] = useState<Record<MealSlot, MealFavorite[]>>(
    () => ({}) as Record<MealSlot, MealFavorite[]>,
  );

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

  const loadMeals = useCallback(async (dailyLogId: string | null) => {
    if (!dailyLogId) {
      setMealLogs([]);
      setMealFoods([]);
      return;
    }
    setMealsLoading(true);
    setPageError(null);
    try {
      const logs = await getMealLogs(dailyLogId);
      const foods = await getMealFoods(logs.map((m) => m.id));
      setMealLogs(logs);
      setMealFoods(foods);
    } catch (e) {
      setPageError(e instanceof Error ? e.message : 'Failed to load meals');
    } finally {
      setMealsLoading(false);
    }
  }, []);

  const dailyLogId = log?.id ?? null;
  useEffect(() => {
    void loadMeals(dailyLogId);
  }, [dailyLogId, loadMeals]);

  /**
   * The daily_logs row is created lazily on the first meal save. Resolves
   * any date, not just the one currently viewed — the offline queue can
   * flush a save for an earlier day than whatever is on screen right now.
   */
  const ensureDailyLogId = useCallback(
    async (forDate: string): Promise<string> => {
      if (!userId) throw new Error('Not signed in.');
      if (forDate === date && log) return log.id;
      const existing = await getDailyLog(userId, forDate);
      if (existing) return existing.id;
      const created = await upsertDailyLog({
        user_id: userId,
        log_date: forDate,
        day_of_week: format(parseISO(forDate), 'EEEE'),
      });
      if (forDate === date) void reload();
      return created.id;
    },
    [userId, date, log, reload],
  );

  // Drain any meal saves queued from an earlier offline session as soon as a
  // user is available — see meal-offline-queue.ts. Deliberately keyed only
  // on userId (not date/log/reload, which change on every day-page and
  // would make this re-fire constantly); the queue itself is empty in the
  // common case, so the extra check is cheap.
  useEffect(() => {
    if (!userId) return;
    if (!hasPendingMealSaves(userId)) return;
    let cancelled = false;
    void flushMealSaveQueue(userId, ensureDailyLogId, saveMeal).then((result) => {
      if (!cancelled && result.flushed > 0) {
        void Promise.all([loadMeals(dailyLogId), reload()]);
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  async function handleSave(slot: MealSlot, input: MealSaveInput): Promise<void> {
    if (!userId) return;
    // One transactional round trip: meal log + foods + daily totals (RPC).
    await saveMealWithOfflineQueue(userId, date, slot, input, ensureDailyLogId, saveMeal);
    await Promise.all([loadMeals(await ensureDailyLogId(date)), reload()]);
  }

  async function handleClear(slot: MealSlot): Promise<void> {
    if (!log) return;
    if (user) {
      await runExclusiveMealSlot(user.id, date, slot, async () => {
        // Wait out any in-flight save, then delete, then dequeue. Dequeueing
        // first would drop an unsynced edit if the delete failed.
        await deleteMeal(log.id, slot);
        dequeueMealSave(user.id, date, slot);
      });
    } else {
      await deleteMeal(log.id, slot);
    }
    await Promise.all([loadMeals(log.id), reload()]);
  }

  /** Add/remove the currently saved meal for this slot from local favorites. */
  function handleToggleFavorite(slot: MealSlot, mealLog: MealLog, foods: MealFood[]) {
    const label = mealLabel(mealLog, foods);
    if (!user || !label) return;
    const userId = user.id;
    const existing = favoritesBySlot[slot] ?? [];
    const match = existing.find((f) => f.label === label);
    if (match) {
      removeFavorite(userId, match.id);
      setFavoritesBySlot((prev) => ({
        ...prev,
        [slot]: (prev[slot] ?? []).filter((f) => f.id !== match.id),
      }));
      return;
    }
    const created = addFavorite(userId, {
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

      {pageError && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{pageError}</p>}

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

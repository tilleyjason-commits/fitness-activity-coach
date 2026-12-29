import { supabase } from './supabase';
import { describeFunctionsInvokeError } from './macro-errors';
import { encodeMealPhoto } from './meal-photo';
import { accessTokenForOwner } from './owner-auth';
import { announceProfileSaved } from './profile-sync';
import { storedFromUnits, unitsFromStored, type UnitSystem } from './units';
import type { RuleResult } from './evaluate';
import { isInapplicableSkip } from './evaluate';
import type {
  DailyLog,
  DailyLogInsert,
  ExerciseLog,
  ExerciseLogInsert,
  MacrosFromAI,
  MealFood,
  MealFoodInsert,
  MealLog,
  MealSlot,
  Profile,
  Recommendation,
  RecommendationInsert,
  Severity,
  SupplementLogRow,
  UserSupplement,
  UserSupplementInsert,
  WeeklySummary,
  WeeklySummaryInsert,
} from './types';

/**
 * Thin typed wrapper around the Supabase client. All row casts live here so the
 * rest of the app works with the types in types.ts.
 */

/**
 * The Error a failed PostgREST/RPC request throws. It keeps the HTTP status
 * (postgrest-js returns it on the response next to `error`) and the
 * PostgREST/Postgres code, so callers can tell a temporary server failure
 * (503, 429, statement timeout) from a refusal. Status 0 (no HTTP answer)
 * and empty codes are left off.
 */
function requestError(
  message: string,
  error: { code?: unknown },
  status: unknown,
): Error & { status?: number; code?: string } {
  const thrown: Error & { status?: number; code?: string } = new Error(message);
  if (typeof status === 'number' && status > 0) thrown.status = status;
  if (typeof error.code === 'string' && error.code !== '') thrown.code = error.code;
  return thrown;
}

/**
 * Pin the owner's captured access token on this request builder, the way
 * workout-repo does, so a later session change on the shared client can't
 * replace it. A builder that can't take the header fails closed instead of
 * silently sending under whatever session the shared client holds.
 */
function pinOwnerToken<B extends { setHeader(name: string, value: string): B }>(
  builder: B,
  accessToken: string,
  operationLabel: string,
): B {
  if (typeof (builder as { setHeader?: unknown }).setHeader !== 'function') {
    throw new Error(`${operationLabel} refused: request cannot be bound to the owner's session`);
  }
  return builder.setHeader('Authorization', `Bearer ${accessToken}`);
}

export async function getProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Profile | null) ?? null;
}

/**
 * Returns true when the profile has at least been started (has a row).
 * The wizard checks this to decide whether to redirect.
 */
export async function hasProfile(userId: string): Promise<boolean> {
  const { count, error } = await supabase
    .from('profiles')
    .select('*', { count: 'exact', head: true })
    .eq('id', userId);
  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}

export async function upsertProfile(profile: Profile): Promise<Profile> {
  // Ownership contract: id and user_id are both auth.uid(). Normalize here so
  // every caller sends a schema-valid payload (profiles.user_id is NOT NULL).
  const payload: Profile = { ...profile, user_id: profile.user_id || profile.id };
  const { data, error } = await supabase
    .from('profiles')
    .upsert(payload, { onConflict: 'id' })
    .select()
    .single();
  if (error) throw new Error(error.message);
  announceProfileSaved(profile.id);
  return data as Profile;
}

export async function getDailyLog(userId: string, logDate: string): Promise<DailyLog | null> {
  const { data, error, status } = await supabase
    .from('daily_logs')
    .select('*')
    .eq('user_id', userId)
    .eq('log_date', logDate)
    .maybeSingle();
  if (error) throw requestError(error.message, error, status);
  return (data as DailyLog | null) ?? null;
}

export async function upsertDailyLog(
  log: DailyLogInsert,
  expectedOwnerId?: string,
): Promise<DailyLog> {
  const accessToken =
    expectedOwnerId !== undefined
      ? await accessTokenForOwner(expectedOwnerId, 'Daily log save')
      : null;
  const builder = supabase
    .from('daily_logs')
    .upsert(log, { onConflict: 'user_id,log_date' })
    .select()
    .single();
  const { data, error, status } = accessToken
    ? await pinOwnerToken(builder, accessToken, 'Daily log save')
    : await builder;
  if (error) throw requestError(error.message, error, status);
  return data as DailyLog;
}

export async function getLogsBetween(
  userId: string,
  startDate: string,
  endDate: string,
): Promise<DailyLog[]> {
  const { data, error } = await supabase
    .from('daily_logs')
    .select('*')
    .eq('user_id', userId)
    .gte('log_date', startDate)
    .lte('log_date', endDate)
    .order('log_date', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as DailyLog[];
}

/** Most recent weigh-ins (rows carrying weekly_weight_lb), oldest → newest. */
export async function getRecentWeighIns(userId: string, limit: number): Promise<DailyLog[]> {
  const { data, error } = await supabase
    .from('daily_logs')
    .select('*')
    .eq('user_id', userId)
    .not('weekly_weight_lb', 'is', null)
    .order('log_date', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return ((data ?? []) as DailyLog[]).reverse();
}

export async function getExerciseLogs(dailyLogIds: string[]): Promise<ExerciseLog[]> {
  if (dailyLogIds.length === 0) return [];
  const { data, error } = await supabase
    .from('exercise_logs')
    .select('*')
    .in('daily_log_id', dailyLogIds);
  if (error) throw new Error(error.message);
  return (data ?? []) as ExerciseLog[];
}

/**
 * Replace the exercise entries for one training session through the
 * transactional replace_exercise_logs RPC (migration 011). Ownership is
 * verified server-side against auth.uid(); no destructive client fallback.
 */
export async function replaceExerciseLogs(
  dailyLogId: string,
  entries: ExerciseLogInsert[],
): Promise<void> {
  const { error } = await supabase.rpc('replace_exercise_logs', {
    p_daily_log_id: dailyLogId,
    p_entries: entries.map(({ daily_log_id: _dailyLogId, ...entry }) => entry),
  });
  if (error) throw new Error(`Training entries save failed (replace_exercise_logs): ${error.message}`);
}

export async function getRecommendations(
  userId: string,
  logDate: string,
): Promise<Recommendation[]> {
  const { data, error } = await supabase
    .from('recommendations')
    .select('*')
    .eq('user_id', userId)
    .eq('log_date', logDate);
  if (error) throw new Error(error.message);
  return (data ?? []) as Recommendation[];
}

export async function getRecommendationsBetween(
  userId: string,
  startDate: string,
  endDate: string,
): Promise<Recommendation[]> {
  const { data, error } = await supabase
    .from('recommendations')
    .select('*')
    .eq('user_id', userId)
    .gte('log_date', startDate)
    .lte('log_date', endDate)
    .order('log_date', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as Recommendation[];
}

/**
 * Manual dismissal. Always stored as passed=false, dismissed=true: a row the
 * system auto-dismissed earlier (passed=true) would otherwise resurface on the
 * next re-evaluation, because only passed=false + dismissed=true means "the
 * user hid this failure".
 */
export async function dismissRecommendation(id: string): Promise<void> {
  const { error } = await supabase
    .from('recommendations')
    .update({ passed: false, dismissed: true })
    .eq('id', id);
  if (error) throw new Error(error.message);
}

export interface LiveRecommendationDismissal {
  userId: string;
  logDate: string;
  ruleId: string;
  message: string;
  severity: Severity;
}

/**
 * Persist a dismissal for a recommendation that exists only as a live
 * re-evaluation (no stored row yet): update the stored row, or insert one.
 */
export async function dismissLiveRecommendation(input: LiveRecommendationDismissal): Promise<void> {
  const dismissStored = async (): Promise<boolean> => {
    const { data, error } = await supabase
      .from('recommendations')
      .update({ passed: false, dismissed: true, message: input.message })
      .eq('user_id', input.userId)
      .eq('log_date', input.logDate)
      .eq('rule_id', input.ruleId)
      .select('id');
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  };
  if (await dismissStored()) return;
  const row: RecommendationInsert = {
    user_id: input.userId,
    log_date: input.logDate,
    rule_id: input.ruleId,
    message: input.message,
    severity: input.severity,
    passed: false,
    dismissed: true,
  };
  const { error } = await supabase.from('recommendations').insert(row);
  if (!error) return;
  // Another tab or device saved it in between: dismiss that row.
  if (error.code === UNIQUE_VIOLATION && (await dismissStored())) return;
  throw new Error(error.message);
}

/** Postgres: a row with this (user_id, log_date, rule_id) already exists (migration 030). */
const UNIQUE_VIOLATION = '23505';

/**
 * One sync in flight per user/date: concurrent runs read the table, decide,
 * then write, so two interleaved runs can each act on a stale read. Each call
 * chains on the previous call for the same key.
 */
const syncChains = new Map<string, Promise<unknown>>();

/**
 * Reconcile the recommendations table with fresh evaluation results:
 * failed rules get a row (once), rules that now pass are marked passed+dismissed.
 * A skipped rule is unknown unless it genuinely no longer applies
 * (isInapplicableSkip: coaching flag off, or a log input the user cleared).
 * Returns the active (failed, undismissed) recommendations for the date.
 */
export function syncRecommendations(
  userId: string,
  logDate: string,
  results: RuleResult[],
): Promise<Recommendation[]> {
  const key = `${userId}:${logDate}`;
  const previous = syncChains.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => runSyncRecommendations(userId, logDate, results));
  syncChains.set(key, run);
  void run.then(
    () => { if (syncChains.get(key) === run) syncChains.delete(key); },
    () => { if (syncChains.get(key) === run) syncChains.delete(key); },
  );
  return run;
}

async function runSyncRecommendations(
  userId: string,
  logDate: string,
  results: RuleResult[],
  retries = 3,
): Promise<Recommendation[]> {
  const existing = await getRecommendations(userId, logDate);
  // Without migration 030 several rows can exist for one rule and date. A
  // manual dismissal (passed=false, dismissed=true) decides for the rule;
  // otherwise the last row read does.
  const rowsByRuleId = new Map<string, Recommendation[]>();
  for (const rec of existing) {
    rowsByRuleId.set(rec.rule_id, [...(rowsByRuleId.get(rec.rule_id) ?? []), rec]);
  }
  const byRuleId = new Map<string, Recommendation>();
  for (const [ruleId, rows] of rowsByRuleId) {
    byRuleId.set(ruleId, rows.find(isManualDismissal) ?? rows[rows.length - 1]);
  }

  const inserts: RecommendationInsert[] = [];
  for (const result of results) {
    const current = byRuleId.get(result.rule.id);
    const ruleRows = rowsByRuleId.get(result.rule.id) ?? [];
    if (result.status === 'fail') {
      if (!current) {
        inserts.push({
          user_id: userId,
          log_date: logDate,
          rule_id: result.rule.id,
          message: result.message,
          severity: result.rule.severity,
          passed: false,
          dismissed: false,
        });
      } else if (current.passed || current.message !== result.message) {
        // A row the system auto-dismissed (on pass or on supplement
        // deactivation) carries passed=true; when its rule fails again it must
        // resurface, so clear dismissed too. Manual dismissals of live
        // failures (passed=false, dismissed=true) are left untouched.
        const patch: Partial<Recommendation> = { passed: false, message: result.message };
        if (current.passed) patch.dismissed = false;
        const update = supabase.from('recommendations').update(patch).eq('id', current.id);
        // Only while it is still as it was read. Another tab may have resurfaced
        // it for the user to dismiss, or resolved it; setting only passed=false
        // on a resolved row would look like a manual dismissal.
        const { error } = await (current.passed
          ? update.eq('passed', true)
          : update.not('passed', 'is', true));
        if (error) throw new Error(error.message);
      }
    } else if (result.status === 'pass') {
      // Resolve every unresolved row of the rule, duplicates included.
      for (const row of ruleRows) {
        if (row.passed) continue;
        const { error } = await supabase
          .from('recommendations')
          .update({ passed: true, dismissed: true, message: result.message })
          .eq('id', row.id);
        if (error) throw new Error(error.message);
      }
    } else if (result.status === 'skipped' && isInapplicableSkip(result)) {
      // Stale active failure whose rule genuinely no longer applies (a log
      // input the user cleared, or the coaching flag turned off): auto-dismiss
      // as passed so it stops showing, preserving manual dismissals. Never for
      // missing weekly context, a trigger, or an evaluation error.
      for (const row of ruleRows) {
        if (row.passed || row.dismissed) continue;
        const { error } = await supabase
          .from('recommendations')
          .update({ passed: true, dismissed: true })
          .eq('id', row.id)
          .not('dismissed', 'is', true);
        if (error) throw new Error(error.message);
      }
    }
  }

  if (inserts.length > 0) {
    const { error } = await supabase.from('recommendations').insert(inserts);
    // Another tab or device saved one of these first, which refuses the whole
    // batch. Decide again from what is stored now.
    if (error?.code === UNIQUE_VIOLATION && retries > 0) {
      return runSyncRecommendations(userId, logDate, results, retries - 1);
    }
    if (error) throw new Error(error.message);
  }

  const refreshed = await getRecommendations(userId, logDate);
  // A rule the user dismissed stays hidden even if a duplicate row is active.
  const dismissedRules = new Set(refreshed.filter(isManualDismissal).map((rec) => rec.rule_id));
  return refreshed.filter((rec) => !rec.passed && !rec.dismissed && !dismissedRules.has(rec.rule_id));
}

function isManualDismissal(rec: Recommendation): boolean {
  return !rec.passed && rec.dismissed;
}

/**
 * Hide recommendations whose rules no longer apply (their built-in supplement
 * was deactivated/removed). Rows are marked passed+dismissed — the same state
 * a passing rule reaches — so syncRecommendations can resurface them if the
 * supplement is reactivated and its rule fails again.
 */
export async function reconcileInapplicableRecommendations(
  userId: string,
  logDate: string,
  ruleIds: string[],
): Promise<void> {
  if (ruleIds.length === 0) return;
  const { error } = await supabase
    .from('recommendations')
    .update({ passed: true, dismissed: true })
    .eq('user_id', userId)
    .eq('log_date', logDate)
    .in('rule_id', ruleIds)
    .eq('passed', false);
  if (error) throw new Error(error.message);
}

/* ------------------------------------------------------------------ */
/* Meal logs (AI macro tracker)                                        */
/* ------------------------------------------------------------------ */

export async function getMealLogs(dailyLogId: string): Promise<MealLog[]> {
  const { data, error } = await supabase
    .from('meal_logs')
    .select('*')
    .eq('daily_log_id', dailyLogId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as MealLog[];
}

export async function getMealFoods(mealLogIds: string[]): Promise<MealFood[]> {
  if (mealLogIds.length === 0) return [];
  const { data, error } = await supabase
    .from('meal_foods')
    .select('*')
    .in('meal_log_id', mealLogIds)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as MealFood[];
}

export interface RecentMeal {
  log: MealLog;
  foods: MealFood[];
}

/**
 * The user's most recently logged meals across all slots. meal_logs has no
 * user_id, so the owner is matched through the day's log, on top of RLS.
 * Callers group/dedupe by slot client-side — this is a "recents" feed, not
 * a per-slot query, so one round trip covers all seven slots.
 */
export async function getRecentMeals(userId: string, limit = 60): Promise<RecentMeal[]> {
  const { data: logs, error } = await supabase
    .from('meal_logs')
    .select('*, daily_logs!inner(user_id)')
    .eq('daily_logs.user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const mealLogs = (logs ?? []).map((row) => {
    const log = { ...row };
    delete log.daily_logs;
    return log as MealLog;
  });
  const foods = await getMealFoods(mealLogs.map((l) => l.id));
  const foodsByMealId = new Map<string, MealFood[]>();
  for (const food of foods) {
    const list = foodsByMealId.get(food.meal_log_id) ?? [];
    list.push(food);
    foodsByMealId.set(food.meal_log_id, list);
  }
  return mealLogs.map((log) => ({ log, foods: foodsByMealId.get(log.id) ?? [] }));
}

/** One meal slot's worth of user input, saved as a single aggregate. */
export interface MealSaveData {
  rawInput: string;
  mealTime: string | null;
  foods: Omit<MealFoodInsert, 'meal_log_id'>[];
}

/**
 * Save one meal slot (log row + food rows + daily macro totals) through the
 * transactional save_meal RPC (migration 011): one atomic round trip, totals
 * computed server-side, ownership verified against auth.uid(). No destructive
 * client fallback — failures surface as retryable errors.
 */
export async function saveMeal(
  dailyLogId: string,
  mealSlot: MealSlot,
  input: MealSaveData,
  expectedOwnerId?: string,
): Promise<void> {
  const accessToken =
    expectedOwnerId !== undefined
      ? await accessTokenForOwner(expectedOwnerId, 'Meal save')
      : null;
  const builder = supabase.rpc('save_meal', {
    p_daily_log_id: dailyLogId,
    p_meal_slot: mealSlot,
    p_meal_time: input.mealTime,
    p_raw_input: input.rawInput || null,
    p_foods: input.foods,
  });
  const { error, status } = accessToken
    ? await pinOwnerToken(builder, accessToken, 'Meal save')
    : await builder;
  if (error) throw requestError(`Meal save failed (save_meal): ${error.message}`, error, status);
}

/** Delete one meal slot and resync daily totals atomically (delete_meal RPC). */
export async function deleteMeal(dailyLogId: string, mealSlot: MealSlot): Promise<void> {
  const { error, status } = await supabase.rpc('delete_meal', {
    p_daily_log_id: dailyLogId,
    p_meal_slot: mealSlot,
  });
  if (error) throw requestError(`Meal delete failed (delete_meal): ${error.message}`, error, status);
}

/** Ask the calculate-macros Edge Function (OpenRouter). */
export async function calculateMacros(
  description: string,
  mealSlot: MealSlot,
): Promise<MacrosFromAI> {
  const { data, error } = await supabase.functions.invoke<MacrosFromAI>('calculate-macros', {
    body: { description, meal_slot: mealSlot },
  });
  if (error) throw new Error(await describeFunctionsInvokeError(error));
  if (!data || !Array.isArray(data.foods)) {
    throw new Error('Macro calculator returned an unexpected response.');
  }
  return data;
}

/** Analyze a photo for the same account that selected it, without persisting the image. */
export async function calculatePhotoMacros(
  file: File,
  mealSlot: MealSlot,
  userId: string,
  signal: AbortSignal,
): Promise<MacrosFromAI> {
  signal.throwIfAborted();
  const photo = await encodeMealPhoto(file);
  signal.throwIfAborted();
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  signal.throwIfAborted();
  if (sessionError || session?.user.id !== userId || !session.access_token) {
    throw new Error('Sign in again to analyze a photo, or add food manually.');
  }
  const { data, error } = await supabase.functions.invoke<MacrosFromAI>('calculate-macros', {
    body: { photo, meal_slot: mealSlot },
    headers: { Authorization: `Bearer ${session.access_token}` },
    signal,
  });
  if (error) throw new Error(await describeFunctionsInvokeError(error));
  if (!data || !Array.isArray(data.foods) || data.foods.length === 0) {
    throw new Error('No foods were returned. Try another photo or add food manually.');
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* User supplements (migration 013)                                    */
/* ------------------------------------------------------------------ */

export async function listSupplements(userId: string): Promise<UserSupplement[]> {
  const { data, error } = await supabase
    .from('user_supplements')
    .select('*')
    .eq('user_id', userId)
    .order('active', { ascending: false })
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as UserSupplement[];
}

/**
 * Insert one supplement. Built-in quick-add passes the canonical slug; custom
 * rows omit slug so the database generates one. No defaults are ever seeded —
 * every row is an explicit user choice.
 */
export async function addSupplement(input: UserSupplementInsert): Promise<UserSupplement> {
  const { data, error } = await supabase
    .from('user_supplements')
    .insert(input)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return data as UserSupplement;
}

export async function updateSupplement(
  id: string,
  patch: Partial<
    Pick<
      UserSupplement,
      'name' | 'dose_amount' | 'dose_unit' | 'instructions' | 'active' | 'sort_order'
    >
  >,
): Promise<UserSupplement> {
  const { data, error } = await supabase
    .from('user_supplements')
    .update(patch)
    .eq('id', id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return data as UserSupplement;
}

/** Hard delete; supplement_logs cascade. Legacy daily_logs history is untouched. */
export async function deleteSupplement(id: string): Promise<void> {
  const { error } = await supabase.from('user_supplements').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export async function getSupplementLogs(
  userId: string,
  logDate: string,
): Promise<SupplementLogRow[]> {
  const { data, error } = await supabase
    .from('supplement_logs')
    .select('*')
    .eq('user_id', userId)
    .eq('log_date', logDate);
  if (error) throw new Error(error.message);
  return (data ?? []) as SupplementLogRow[];
}

/**
 * The ONLY write path for taken/untaken: the set_supplement_taken RPC
 * (migration 013) writes the presence row and syncs the matching legacy
 * daily_logs boolean server-side in one transaction. No client-side dual
 * write or fallback — failures surface as retryable errors.
 */
export async function setSupplementTaken(
  supplementId: string,
  logDate: string,
  taken: boolean,
  expectedOwnerId?: string,
): Promise<void> {
  const accessToken =
    expectedOwnerId !== undefined
      ? await accessTokenForOwner(expectedOwnerId, 'Supplement save')
      : null;
  const builder = supabase.rpc('set_supplement_taken', {
    p_supplement_id: supplementId,
    p_log_date: logDate,
    p_taken: taken,
  });
  const { error, status } = accessToken
    ? await pinOwnerToken(builder, accessToken, 'Supplement save')
    : await builder;
  if (error) {
    throw requestError(
      `Supplement save failed (set_supplement_taken): ${error.message}`,
      error,
      status,
    );
  }
}

export async function upsertWeeklySummary(summary: WeeklySummaryInsert): Promise<WeeklySummary> {
  const { data, error } = await supabase
    .from('weekly_summaries')
    .upsert(summary, { onConflict: 'user_id,week_start' })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return data as WeeklySummary;
}

/** Preferred unit system (stored as 'lb' | 'kg' in user_settings). Defaults to US. */
export async function getPreferredUnits(userId: string): Promise<UnitSystem> {
  const { data, error } = await supabase
    .from('user_settings')
    .select('preferred_units')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return unitsFromStored((data as { preferred_units: string } | null)?.preferred_units);
}

export async function savePreferredUnits(userId: string, units: UnitSystem): Promise<void> {
  const { error } = await supabase.from('user_settings').upsert(
    {
      user_id: userId,
      preferred_units: storedFromUnits(units),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
  if (error) throw new Error(error.message);
}

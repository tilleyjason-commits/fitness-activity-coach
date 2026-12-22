import rulesJson from '../../rules/rules.json';
import {
  MEAL_TIMING,
  addMinutesToHhmm,
  muscleForExercise,
  postGymMealDeadline,
  resolveMealTiming,
  resolveTargets,
} from './constants';
import type { DailyLog, ExerciseLog, Profile, Recommendation, Severity, WeeklyRoutines } from './types';
import { SEVERITY_ORDER } from './types';
import { isSupplementRuleApplicable } from './supplements';
import { routineHasItems } from './workout-mappers';

/**
 * Rule evaluation engine.
 *
 * Rules live in /rules/rules.json. Each rule has:
 *  - trigger:  a pseudo-path condition ("log.day.complete", "log.sleep.bedtime.exists",
 *              "log.day_of_week == 'Sunday'", ...) deciding whether the rule applies.
 *  - evaluate: a JS-ish boolean expression over daily-log fields, using AND/OR/NOT
 *              keywords ("daily_protein >= 195", "bedtime >= '21:30' AND bedtime <= '22:30'").
 *  - pass/fail: message templates with {expression} interpolation (ternaries allowed,
 *              plus an abs() helper).
 *
 * Expressions run through a small recursive-descent interpreter (no new Function /
 * eval). The flat context is built from the day's log, profile-derived targets,
 * and weekly metrics. Rules whose referenced fields are not logged yet are
 * reported as 'skipped' (gray), not failed.
 */

export interface Rule {
  id: string;
  domain: string;
  description: string;
  trigger: string;
  evaluate: string;
  pass: string;
  fail: string;
  severity: Severity;
  evidence?: string;
  /** Profile coaching flag the rule needs; the rule is skipped without it. */
  requires_flag?: string;
}

export type RuleStatus = 'pass' | 'fail' | 'skipped';

/**
 * Why a rule was skipped. Only `not_opted_in` and `missing_input` for a field
 * the user can clear on their log mean the rule genuinely no longer applies;
 * everything else (trigger off, evaluation error, missing weekly context) is
 * "unknown", never "passed".
 */
export type SkipReason = 'not_opted_in' | 'trigger' | 'missing_input' | 'error';

export interface RuleResult {
  rule: Rule;
  status: RuleStatus;
  message: string;
  skipReason?: SkipReason;
  /** Context fields that were null/undefined when skipReason is 'missing_input'. */
  missingFields?: string[];
}

export type EvalValue = string | number | boolean | null | ((n: number) => number);
export type EvalContext = Record<string, EvalValue>;

interface RawRule {
  id: string;
  domain: string;
  description: string;
  trigger: string;
  evaluate: string;
  pass: string;
  fail: string;
  severity: string;
  evidence?: string;
  requires_flag?: string;
}

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

function toSeverity(value: string): Severity {
  return (SEVERITIES as readonly string[]).includes(value) ? (value as Severity) : 'info';
}

let cachedRules: Rule[] | null = null;

/** Flatten every domain group in rules.json into one typed list. */
export function getAllRules(): Rule[] {
  if (cachedRules) return cachedRules;
  const groups = rulesJson.rules as unknown as Record<string, RawRule[]>;
  cachedRules = Object.values(groups)
    .flat()
    .map((raw) => ({ ...raw, severity: toSeverity(raw.severity) }));
  return cachedRules;
}

export function getRuleById(id: string): Rule | null {
  return getAllRules().find((r) => r.id === id) ?? null;
}

/* ------------------------------------------------------------------ */
/* Expression evaluation                                               */
/* ------------------------------------------------------------------ */

const IDENTIFIER_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const EXPR_KEYWORDS = new Set(['true', 'false', 'null', 'AND', 'OR', 'NOT', 'abs']);

/** Identifiers an expression reads (string literals stripped first). */
export function referencedFields(expr: string): string[] {
  const stripped = expr.replace(/'[^']*'|"[^"]*"/g, '');
  const matches = stripped.match(IDENTIFIER_RE) ?? [];
  return [...new Set(matches.filter((token) => !EXPR_KEYWORDS.has(token)))];
}

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'eof' };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let value = '';
      while (i < input.length && input[i] !== quote) {
        value += input[i];
        i += 1;
      }
      if (i >= input.length) throw new Error('Unterminated string');
      i += 1;
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      let raw = '';
      while (i < input.length && /[0-9.]/.test(input[i])) {
        raw += input[i];
        i += 1;
      }
      tokens.push({ kind: 'number', value: Number(raw) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let raw = '';
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i])) {
        raw += input[i];
        i += 1;
      }
      tokens.push({ kind: 'id', value: raw });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (['==', '!=', '>=', '<=', '&&', '||'].includes(two)) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('()?:!><+-*/,'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' in expression`);
  }
  tokens.push({ kind: 'eof' });
  return tokens;
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly context: EvalContext,
  ) {}

  parse(): unknown {
    const value = this.parseTernary();
    this.expect('eof');
    return value;
  }

  private peek(): Token {
    return this.tokens[this.pos] ?? { kind: 'eof' };
  }

  private next(): Token {
    const token = this.peek();
    this.pos += 1;
    return token;
  }

  private matchOp(...ops: string[]): string | null {
    const token = this.peek();
    if (token.kind === 'op' && ops.includes(token.value)) {
      this.pos += 1;
      return token.value;
    }
    return null;
  }

  private expect(kind: Token['kind'] | 'op', value?: string): Token {
    const token = this.next();
    if (kind === 'op') {
      if (token.kind !== 'op' || (value !== undefined && token.value !== value)) {
        throw new Error(`Expected operator ${value ?? ''}`.trim());
      }
      return token;
    }
    if (token.kind !== kind) throw new Error(`Expected ${kind}`);
    return token;
  }

  private parseTernary(): unknown {
    const condition = this.parseOr();
    if (!this.matchOp('?')) return condition;
    const whenTrue = this.parseTernary();
    this.expect('op', ':');
    const whenFalse = this.parseTernary();
    return condition ? whenTrue : whenFalse;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.matchOp('||') || this.matchKeyword('OR')) {
      const right = this.parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseNot();
    while (this.matchOp('&&') || this.matchKeyword('AND')) {
      const right = this.parseNot();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  private matchKeyword(word: string): boolean {
    const token = this.peek();
    if (token.kind === 'id' && token.value === word) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private parseNot(): unknown {
    if (this.matchOp('!') || this.matchKeyword('NOT')) {
      return !this.parseNot();
    }
    return this.parseComparison();
  }

  private parseComparison(): unknown {
    const left = this.parseAdd();
    const op = this.matchOp('==', '!=', '>=', '<=', '>', '<');
    if (!op) return left;
    const right = this.parseAdd();
    switch (op) {
      case '==':
        return left == right;
      case '!=':
        return left != right;
      case '>=':
        return (left as number | string) >= (right as number | string);
      case '<=':
        return (left as number | string) <= (right as number | string);
      case '>':
        return (left as number | string) > (right as number | string);
      case '<':
        return (left as number | string) < (right as number | string);
      default:
        return false;
    }
  }

  private parseAdd(): unknown {
    let left = this.parseMul();
    let op = this.matchOp('+', '-');
    while (op) {
      const right = this.parseMul();
      left = op === '+' ? Number(left) + Number(right) : Number(left) - Number(right);
      op = this.matchOp('+', '-');
    }
    return left;
  }

  private parseMul(): unknown {
    let left = this.parseUnary();
    let op = this.matchOp('*', '/');
    while (op) {
      const right = this.parseUnary();
      left = op === '*' ? Number(left) * Number(right) : Number(left) / Number(right);
      op = this.matchOp('*', '/');
    }
    return left;
  }

  private parseUnary(): unknown {
    if (this.matchOp('+')) return Number(this.parseUnary());
    if (this.matchOp('-')) return -Number(this.parseUnary());
    return this.parsePrimary();
  }

  private parsePrimary(): unknown {
    const token = this.peek();
    if (token.kind === 'number') {
      this.pos += 1;
      return token.value;
    }
    if (token.kind === 'string') {
      this.pos += 1;
      return token.value;
    }
    if (token.kind === 'id') {
      this.pos += 1;
      if (token.value === 'true') return true;
      if (token.value === 'false') return false;
      if (token.value === 'null') return null;
      if (this.matchOp('(')) {
        const arg = this.parseTernary();
        this.expect('op', ')');
        if (token.value === 'abs') {
          const fn = this.context.abs;
          if (typeof fn === 'function') return fn(Number(arg));
          return Math.abs(Number(arg));
        }
        throw new Error(`Unknown function ${token.value}`);
      }
      return this.context[token.value] ?? null;
    }
    if (this.matchOp('(')) {
      const value = this.parseTernary();
      this.expect('op', ')');
      return value;
    }
    throw new Error('Unexpected token in expression');
  }
}

/** Run one DSL expression against the context. Throws on bad syntax. */
export function runExpression(expr: string, context: EvalContext): unknown {
  const parser = new ExprParser(tokenize(expr.trim()), context);
  return parser.parse();
}

/**
 * Fill {expression} placeholders in a message template. Runs innermost-first and
 * iterates so templates that nest a placeholder inside a quoted string (the
 * weekly_priority rule does) resolve fully.
 */
export function interpolate(template: string, context: EvalContext): string {
  let out = template;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out.replace(/\{([^{}]+)\}/g, (match, expr: string) => {
      try {
        const value = runExpression(expr, context);
        if (value === null || value === undefined) return '—';
        return String(value);
      } catch {
        return match;
      }
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Trigger conditions                                                  */
/* ------------------------------------------------------------------ */

/** Maps trigger pseudo-paths onto context field names. Longest keys match first. */
const TRIGGER_PATHS: Record<string, string> = {
  'log.training.completed': 'training_done',
  'log.training.time': 'training_time',
  'log.last_caffeine_time': 'last_caffeine_time',
  'log.sleep.bedtime': 'bedtime',
  'log.sleep.waketime': 'waketime',
  'log.sleep.quality': 'sleep_quality',
  'log.day_of_week': 'day_of_week',
  'log.dinner_logged': 'dinner_logged',
  'log.nutrition': 'nutrition_logged',
};

/** Decide whether a rule applies to this day's context. */
export function checkTrigger(trigger: string, context: EvalContext): boolean {
  const t = trigger.trim();

  return t.split(/\bAND\b/).every((clause) => checkTriggerClause(clause.trim(), context));
}

function resolveTriggerPath(path: string): string {
  if (TRIGGER_PATHS[path]) return TRIGGER_PATHS[path];
  // Generic log.field → field (covers log.training_done, log.daily_protein_g, …).
  if (path.startsWith('log.')) {
    const rest = path.slice(4);
    if (TRIGGER_PATHS[`log.${rest}`]) return TRIGGER_PATHS[`log.${rest}`];
    return rest.includes('.') ? (rest.split('.').pop() ?? rest) : rest;
  }
  return path.split('.').pop() ?? path;
}

/** Rewrite trigger pseudo-paths to flat context identifiers. */
function rewriteTriggerExpression(clause: string): string {
  let expr = clause;
  const paths = Object.keys(TRIGGER_PATHS).sort((a, b) => b.length - a.length);
  for (const path of paths) {
    expr = expr.split(path).join(TRIGGER_PATHS[path]);
  }
  // Any remaining log.field segments become the bare field name.
  expr = expr.replace(/\blog\.([A-Za-z_][A-Za-z0-9_]*)/g, '$1');
  return expr;
}

function checkTriggerClause(clause: string, context: EvalContext): boolean {
  if (clause === 'log.day.complete') {
    return context.day_complete === true;
  }

  if (clause.endsWith('.exists')) {
    const field = resolveTriggerPath(clause.slice(0, -'.exists'.length));
    const value = context[field];
    return value !== null && value !== undefined && value !== '';
  }

  const expr = rewriteTriggerExpression(clause);

  // Bare path with no comparison ("log.training.completed") → truthiness check.
  if (!/[<>=!]/.test(expr)) {
    const field = resolveTriggerPath(expr);
    return Boolean(context[field]);
  }

  try {
    return Boolean(runExpression(expr, context));
  } catch (error) {
    console.error(`Trigger clause "${clause}" failed to evaluate:`, error);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Context building                                                    */
/* ------------------------------------------------------------------ */

/** Postgres TIME columns come back as HH:MM:SS; rule literals are HH:MM. */
export function toHHMM(time: string | null): string | null {
  if (!time) return null;
  return time.length > 5 ? time.slice(0, 5) : time;
}

/** Compare a logged caffeine time against the configured cutoff. */
export function isCaffeineBeforeCutoff(
  time: string | null,
  cutoff: string = MEAL_TIMING.caffeineCutoff,
): boolean {
  const normalized = toHHMM(time);
  return normalized !== null && normalized < cutoff;
}

export interface WeeklyDerived {
  weekly_sets_per_muscle: number | null;
  weekly_face_pulls: number | null;
  weekly_weight_change_lbs: number | null;
  waist_change_inches: number | null;
  weekly_compliance_pct: number | null;
  weekly_performance_trend: 'up' | 'stable' | 'dropping' | null;
  weakest_area: string | null;
  missed_sessions: number | null;
  /** Routine days that passed without a workout or a make-up. Null when training is not scored. */
  missed_training_dates: readonly string[] | null;
  /** Newest weigh-in of this week, else of last week. */
  latest_weight_lb: number | null;
}

export const EMPTY_WEEKLY: WeeklyDerived = {
  weekly_sets_per_muscle: null,
  weekly_face_pulls: null,
  weekly_weight_change_lbs: null,
  waist_change_inches: null,
  weekly_compliance_pct: null,
  weekly_performance_trend: null,
  weakest_area: null,
  missed_sessions: null,
  missed_training_dates: null,
  latest_weight_lb: null,
};

/** Hours slept between bedtime and waketime (HH:MM), crossing midnight. Null if either is missing. */
export function sleepHours(bedtime: string | null, waketime: string | null): number | null {
  if (!bedtime || !waketime) return null;
  const toMin = (hhmm: string): number | null => {
    const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const bed = toMin(bedtime);
  const wake = toMin(waketime);
  if (bed === null || wake === null) return null;
  const minutes = (wake - bed + 24 * 60) % (24 * 60);
  return Math.round((minutes / 60) * 10) / 10;
}

/** Whole weeks between the last deload and the log date. Null when no deload is recorded. */
export function weeksSinceDeload(lastDeload: string | null, logDate: string): number | null {
  if (!lastDeload) return null;
  const ms = Date.parse(`${logDate}T00:00:00Z`) - Date.parse(`${lastDeload.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(ms) || ms < 0) return null;
  return Math.floor(ms / (7 * 24 * 60 * 60 * 1000));
}

/** Today's date in the device's local zone as yyyy-MM-dd. */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type WeightGoal = 'lose' | 'gain' | 'maintain';

/**
 * Which way the user wants their weight to go. Null without a goal or a weight.
 * Weigh-ins do not update the profile, so a measured weight comes first.
 */
export function weightGoal(profile: Profile | null, measuredLb: number | null = null): WeightGoal | null {
  const weight = measuredLb ?? profile?.weight_lb;
  const goal = profile?.goal_weight_lb;
  if (!weight || !goal) return null;
  if (goal === weight) return 'maintain';
  return goal < weight ? 'lose' : 'gain';
}

export function buildContext(
  log: DailyLog,
  weekly: WeeklyDerived = EMPTY_WEEKLY,
  profile: Profile | null = null,
  today: string = localToday(),
): EvalContext {
  const targets = resolveTargets(profile);
  const timing = resolveMealTiming(profile);
  const { missed_training_dates: missedDates, latest_weight_lb: measuredLb, ...weeklyFields } = weekly;
  const dayComplete = log.log_date < today;
  const missedTraining = missedDates?.includes(log.log_date) ?? false;
  const fatFloor = Math.round(targets.fatG * 0.7);
  // A total can still rise today, so "too low" is only known once the day is over.
  // A cleared total stays a missing input, which resolves a stored warning.
  const settled = (value: number | null, min: number) => dayComplete || value === null || value >= min;
  return {
    // Daily log fields (times normalized to HH:MM for lexical comparison)
    log_date: log.log_date,
    day_of_week: log.day_of_week,
    training_done: log.training_done,
    training_session_type: log.training_session_type,
    compound_rir: log.compound_rir,
    isolation_rir: log.isolation_rir,
    double_progression_followed: log.double_progression_followed,
    barbell_squat_done: log.barbell_squat_done,
    barbell_ohp_done: log.barbell_ohp_done,
    daily_calories: log.daily_calories,
    daily_protein_g: log.daily_protein_g,
    daily_carbs_g: log.daily_carbs_g,
    daily_fat_g: log.daily_fat_g,
    pre_gym_snack_time: toHHMM(log.pre_gym_snack_time),
    post_gym_meal_time: toHHMM(log.post_gym_meal_time),
    snack_3pm_logged: log.snack_3pm_logged,
    casein_taken: log.casein_taken,
    dinner_logged: log.dinner_logged,
    dinner_plates: log.dinner_plates,
    dinner_protein_first: log.dinner_protein_first,
    candy_cravings_today: log.candy_cravings_today,
    creatine_taken: log.creatine_taken,
    vitamin_d_taken: log.vitamin_d_taken,
    magnesium_taken: log.magnesium_taken,
    caffeine_mg: log.caffeine_mg,
    last_caffeine_time: toHHMM(log.last_caffeine_time),
    caffeine_cutoff_respected: log.caffeine_cutoff_respected,
    bedtime: toHHMM(log.bedtime),
    waketime: toHHMM(log.waketime),
    last_screen_time: toHHMM(log.last_screen_time),
    early_wake: log.early_wake,
    sleep_quality: log.sleep_quality,
    energy_score: log.energy_score,
    stress_score: log.stress_score,
    hunger_score: log.hunger_score,
    weekly_weight_lb: log.weekly_weight_lb,
    weekly_waist_inches: log.weekly_waist_inches,

    // Fields rules reference that the engine used to omit (null => rule skipped, never failed)
    sleep_hours: sleepHours(toHHMM(log.bedtime), toHHMM(log.waketime)),
    meals_count: log.meals_count,
    session_minutes: log.session_minutes,
    compound_rest: log.compound_rest_sec,
    isolation_rest: log.isolation_rest_sec,
    full_rom_followed: log.full_rom_followed,
    weeks_since_deload: weeksSinceDeload(log.last_deload_date, log.log_date),
    caffeine_mg_per_kg:
      log.caffeine_mg !== null && profile?.weight_lb
        ? Math.round((log.caffeine_mg / (profile.weight_lb / 2.20462)) * 10) / 10
        : null,

    // Aliases the rule DSL uses
    daily_protein: log.daily_protein_g,
    day: log.day_of_week,
    wake_time: toHHMM(log.waketime),
    weekly_weight_change: weekly.weekly_weight_change_lbs,

    // Profile-driven targets (rules should prefer these over hardcoded bands)
    target_calories: targets.calories,
    target_calories_min: targets.caloriesMin,
    target_calories_max: targets.caloriesMax,
    target_protein: targets.proteinG,
    target_protein_min: targets.proteinMinG,
    target_protein_max: targets.proteinMaxG,
    target_carbs: targets.carbsG,
    target_fat: targets.fatG,
    fat_floor: fatFloor,
    calories_settled: settled(log.daily_calories, targets.caloriesMin),
    protein_settled: settled(log.daily_protein_g, targets.proteinMinG),
    fat_settled: settled(log.daily_fat_g, fatFloor),
    weight_goal: weightGoal(profile, measuredLb),

    // Profile-driven timing windows (rules must use these — never clock literals)
    caffeine_cutoff: timing.caffeineCutoff,
    target_bedtime: timing.bedtime,
    target_waketime: timing.waketime,
    bedtime_window_start: addMinutesToHhmm(timing.bedtime, -30),
    bedtime_window_end: addMinutesToHhmm(timing.bedtime, 30),
    screen_cutoff: addMinutesToHhmm(timing.bedtime, -30),
    waketime_window_start: addMinutesToHhmm(timing.waketime, -30),
    waketime_window_end: addMinutesToHhmm(timing.waketime, 30),
    pre_gym_target: timing.preGymSnack,
    pre_gym_window_start: addMinutesToHhmm(timing.preGymSnack, -15),
    pre_gym_window_end: addMinutesToHhmm(timing.preGymSnack, 15),
    post_gym_deadline: postGymMealDeadline(timing),
    post_gym_target: timing.postGymMeal,
    snack_target: timing.snack3pm,
    casein_target: timing.casein,

    // Weekly derived metrics
    ...weeklyFields,
    training_day_missed: missedTraining,
    training_day_scored: missedDates !== null && (missedTraining || log.training_done),

    // Trigger synthetics. End-of-day rules (casein, 3 p.m. snack, supplements,
    // wake time...) only score a day that is over. Scoring today's row would
    // fail every morning default for things the user has not had time to do.
    day_complete: dayComplete,
    nutrition_logged: log.daily_calories !== null || log.daily_protein_g !== null,
    training_time: toHHMM(profile?.training_time ?? timing.training),

    // Template helper
    abs: (n: number) => Math.abs(n),
  };
}

/** A rule with `requires_flag` applies only to profiles that opted in. */
export function ruleAppliesToProfile(rule: Rule, profile: Profile | null | undefined): boolean {
  if (!rule.requires_flag) return true;
  return (profile?.coaching_flags ?? []).includes(rule.requires_flag);
}

/** Context identifiers that come from weekly-derived data, not today's log. */
export const WEEKLY_CONTEXT_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(EMPTY_WEEKLY),
  'weekly_weight_change',
  'training_day_missed',
  'training_day_scored',
]);

function mentionsWeeklyField(text: string): boolean {
  for (const field of WEEKLY_CONTEXT_FIELDS) {
    if (new RegExp(`\\b${field}\\b`).test(text)) return true;
  }
  return false;
}

/** True when a rule reads weekly-derived context in its trigger, test or messages. */
export function isWeeklyDependentRule(rule: Rule): boolean {
  return [rule.trigger, rule.evaluate, rule.pass, rule.fail].some(mentionsWeeklyField);
}

/**
 * A skipped result that means the rule genuinely no longer applies to this
 * day: the user is not opted in to its coaching flag, or a log input it reads
 * was cleared. A skip caused by missing weekly context, a trigger, or an
 * evaluation error is unknown and must never dismiss a stored recommendation.
 */
export function isInapplicableSkip(result: RuleResult): boolean {
  if (result.status !== 'skipped') return false;
  if (result.skipReason === 'not_opted_in') return true;
  if (result.skipReason === 'missing_input') {
    const missing = result.missingFields ?? [];
    return missing.length > 0 && missing.every((field) => !WEEKLY_CONTEXT_FIELDS.has(field));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Rule evaluation                                                     */
/* ------------------------------------------------------------------ */

export function evaluateRule(rule: Rule, context: EvalContext): RuleResult {
  const missingFields = referencedFields(rule.evaluate).filter(
    (field) => context[field] === null || context[field] === undefined,
  );
  if (missingFields.length > 0) {
    return {
      rule,
      status: 'skipped',
      message: rule.description,
      skipReason: 'missing_input',
      missingFields,
    };
  }
  try {
    const passed = Boolean(runExpression(rule.evaluate, context));
    const template = passed ? rule.pass : rule.fail;
    return {
      rule,
      status: passed ? 'pass' : 'fail',
      message: interpolate(template, context),
    };
  } catch (error) {
    console.error(`Rule ${rule.id} evaluation failed:`, error);
    return { rule, status: 'skipped', message: rule.description, skipReason: 'error' };
  }
}

/** Evaluate every rule against one day. Rules whose trigger doesn't apply are skipped. */
export function evaluateDay(
  log: DailyLog,
  weekly: WeeklyDerived = EMPTY_WEEKLY,
  profile: Profile | null = null,
  today: string = localToday(),
): RuleResult[] {
  const context = buildContext(log, weekly, profile, today);
  return getAllRules().map((rule): RuleResult => {
    if (!ruleAppliesToProfile(rule, profile)) {
      return { rule, status: 'skipped', message: rule.description, skipReason: 'not_opted_in' };
    }
    if (!checkTrigger(rule.trigger, context)) {
      return { rule, status: 'skipped', message: rule.description, skipReason: 'trigger' };
    }
    return evaluateRule(rule, context);
  });
}

export function sortBySeverity(results: RuleResult[]): RuleResult[] {
  return [...results].sort(
    (a, b) => SEVERITY_ORDER[a.rule.severity] - SEVERITY_ORDER[b.rule.severity],
  );
}

/* ------------------------------------------------------------------ */
/* Weekly derived metrics                                              */
/* ------------------------------------------------------------------ */

export interface AreaScore {
  key: string;
  label: string;
  passed: number;
  total: number;
  pct: number | null;
}

function scoreArea(key: string, label: string, passed: number, total: number): AreaScore {
  return { key, label, passed, total, pct: total > 0 ? Math.round((passed / total) * 100) : null };
}

/** What a week is scored against. Anything unknown is left out of the score. */
export interface WeekScoring {
  /** First date that can count as missed, yyyy-MM-dd. See firstScoredDay. */
  firstDay?: string;
  today?: string;
  /** Weekdays with a workout in the weekly routine. */
  trainingDays?: ReadonlySet<string> | null;
  activeSupplementSlugs?: ReadonlySet<string> | null;
}

/** Weekdays that have at least one exercise or cardio item in the weekly routine. */
export function trainingDaysOf(routines: Partial<WeeklyRoutines>): Set<string> {
  return new Set(Object.values(routines).filter(routineHasItems).map((routine) => routine.day));
}

/** Monday, or the first logged day when the week before is empty: a new user missed nothing earlier. */
export function firstScoredDay(weekStart: string, weekLogs: DailyLog[], prevWeekLogs: DailyLog[]): string {
  if (prevWeekLogs.length > 0) return weekStart;
  return weekLogs.reduce(
    (first, log) => (first === null || log.log_date < first ? log.log_date : first),
    null as string | null,
  ) ?? weekStart;
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Routine days due so far this week and the ones missed. Today is due only once
 * it is trained. Each workout on a day off makes up for one missed day, oldest
 * first. Null when there is no schedule to score against.
 */
function scoreTraining(weekLogs: DailyLog[], scoring: WeekScoring): { due: number; missed: string[] } | null {
  const { firstDay, trainingDays, today = localToday() } = scoring;
  if (!firstDay || !trainingDays || trainingDays.size === 0 || weekLogs.length === 0) return null;
  const trained = new Set(weekLogs.filter((log) => log.training_done).map((log) => log.log_date));

  let due = 0;
  let makeUps = 0;
  const skipped: string[] = [];
  const cursor = new Date(`${firstDay}T00:00:00Z`);
  do {
    const date = cursor.toISOString().slice(0, 10);
    const done = trained.has(date);
    if (!trainingDays.has(WEEKDAY_NAMES[cursor.getUTCDay()])) {
      if (done) makeUps += 1;
    } else if (done || date < today) {
      due += 1;
      if (!done) skipped.push(date);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  } while (cursor.getUTCDay() !== 1); // Weeks start on Monday.
  return { due, missed: skipped.slice(makeUps) };
}

/** Per-domain compliance across one week of logs (drives the weekly bar chart). */
export function computeAreaScores(
  weekLogs: DailyLog[],
  profile: Profile | null = null,
  scoring: WeekScoring = {},
): AreaScore[] {
  const today = scoring.today ?? localToday();
  const training = scoreTraining(weekLogs, scoring);
  const targets = resolveTargets(profile);
  const timing = resolveMealTiming(profile);
  const flags = new Set(profile?.coaching_flags ?? []);

  let proteinPass = 0;
  let proteinTotal = 0;
  let caseinPass = 0;
  let snackPass = 0;
  let caffeinePass = 0;
  let caffeineTotal = 0;
  let sleepPass = 0;
  let sleepTotal = 0;
  let creatinePass = 0;
  // Today counts only for what is already done; the rest can still happen.
  const daysDue = (done: (log: DailyLog) => boolean) =>
    weekLogs.filter((log) => log.log_date < today || done(log)).length;

  for (const log of weekLogs) {
    if (log.daily_protein_g !== null) {
      const met = log.daily_protein_g >= targets.proteinMinG;
      if (met || log.log_date < today) proteinTotal += 1;
      if (met) proteinPass += 1;
    }
    if (log.casein_taken) caseinPass += 1;
    if (log.snack_3pm_logged) snackPass += 1;
    const caffeine = toHHMM(log.last_caffeine_time);
    if (caffeine !== null) {
      caffeineTotal += 1;
      if (isCaffeineBeforeCutoff(caffeine, timing.caffeineCutoff)) caffeinePass += 1;
    }
    if (log.sleep_quality !== null) {
      sleepTotal += 1;
      if (log.sleep_quality >= 3) sleepPass += 1;
    }
    if (log.creatine_taken) creatinePass += 1;
  }

  const areas: AreaScore[] = [
    scoreArea(
      'training',
      'Training',
      training ? training.due - training.missed.length : 0,
      training?.due ?? 0,
    ),
    scoreArea('protein', 'Protein', proteinPass, proteinTotal),
  ];
  if (flags.has('habit_casein')) {
    areas.push(scoreArea('casein', 'Casein', caseinPass, daysDue((log) => log.casein_taken)));
  }
  if (flags.has('habit_snack_3pm')) {
    areas.push(scoreArea('3pm_snack', '3pm snack', snackPass, daysDue((log) => log.snack_3pm_logged)));
  }
  if (flags.has('habit_caffeine_cutoff')) {
    areas.push(scoreArea('caffeine', 'Caffeine cutoff', caffeinePass, caffeineTotal));
  }
  areas.push(scoreArea('sleep', 'Sleep quality', sleepPass, sleepTotal));
  if (scoring.activeSupplementSlugs?.has('creatine')) {
    areas.push(scoreArea('creatine', 'Creatine', creatinePass, daysDue((log) => log.creatine_taken)));
  }
  return areas;
}

const WEAKEST_AREA_CANDIDATES = ['casein', '3pm_snack', 'caffeine', 'training', 'protein'];

function latestValue(
  logs: DailyLog[],
  pick: (log: DailyLog) => number | null,
): number | null {
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const value = pick(logs[i]);
    if (value !== null) return value;
  }
  return null;
}

function averageRepsByExercise(exercises: ExerciseLog[]): Map<string, number> {
  const sums = new Map<string, { total: number; count: number }>();
  for (const ex of exercises) {
    if (ex.reps_completed === null) continue;
    const key = ex.exercise_name.trim().toLowerCase();
    const entry = sums.get(key) ?? { total: 0, count: 0 };
    entry.total += ex.reps_completed;
    entry.count += 1;
    sums.set(key, entry);
  }
  const averages = new Map<string, number>();
  for (const [key, { total, count }] of sums) {
    averages.set(key, total / count);
  }
  return averages;
}

/**
 * Weekly metrics the Sunday rules read (volume, face pulls, weight/waist deltas,
 * compliance, performance trend, weakest area).
 */
export function computeWeeklyDerived(
  weekLogs: DailyLog[],
  weekExercises: ExerciseLog[],
  prevWeekLogs: DailyLog[] = [],
  prevWeekExercises: ExerciseLog[] = [],
  profile: Profile | null = null,
  scoring: WeekScoring = {},
): WeeklyDerived {
  const sorted = [...weekLogs].sort((a, b) => a.log_date.localeCompare(b.log_date));
  const prevSorted = [...prevWeekLogs].sort((a, b) => a.log_date.localeCompare(b.log_date));

  const trainedDays = sorted.filter((log) => log.training_done).length;
  const missed_training_dates = scoreTraining(sorted, scoring)?.missed ?? null;

  // Face pulls: distinct sessions containing a face-pull entry with completed sets
  const facePullDays = new Set(
    weekExercises
      .filter((ex) => /face\s*pull/i.test(ex.exercise_name) && (ex.sets_completed ?? 0) > 0)
      .map((ex) => ex.daily_log_id),
  );

  // Average completed sets per muscle group hit this week
  const setsByMuscle = new Map<string, number>();
  for (const ex of weekExercises) {
    const muscle = muscleForExercise(ex.exercise_name);
    if (!muscle) continue;
    setsByMuscle.set(muscle, (setsByMuscle.get(muscle) ?? 0) + (ex.sets_completed ?? 0));
  }
  const muscleSets = [...setsByMuscle.values()].filter((sets) => sets > 0);
  const weekly_sets_per_muscle = muscleSets.length
    ? Math.round(muscleSets.reduce((a, b) => a + b, 0) / muscleSets.length)
    : null;

  // Weight / waist deltas vs the previous week's weigh-in
  const thisWeight = latestValue(sorted, (l) => l.weekly_weight_lb);
  const prevWeight = latestValue(prevSorted, (l) => l.weekly_weight_lb);
  const weekly_weight_change_lbs =
    thisWeight !== null && prevWeight !== null
      ? Math.round((thisWeight - prevWeight) * 10) / 10
      : null;

  const thisWaist = latestValue(sorted, (l) => l.weekly_waist_inches);
  const prevWaist = latestValue(prevSorted, (l) => l.weekly_waist_inches);
  const waist_change_inches =
    thisWaist !== null && prevWaist !== null
      ? Math.round((thisWaist - prevWaist) * 10) / 10
      : null;

  // Overall compliance across all scored areas
  const areas = computeAreaScores(sorted, profile, scoring);
  const totalChecks = areas.reduce((sum, a) => sum + a.total, 0);
  const totalPassed = areas.reduce((sum, a) => sum + a.passed, 0);
  const weekly_compliance_pct =
    totalChecks > 0 ? Math.round((totalPassed / totalChecks) * 100) : null;

  // Weakest area among the coached priorities (rule weekly_priority ternary keys)
  let weakest_area: string | null = null;
  let worstPct = 80; // anything at/above 80% is on track
  for (const area of areas) {
    if (area.pct === null || !WEAKEST_AREA_CANDIDATES.includes(area.key)) continue;
    // With nothing scored yet there is no priority, not an "on track".
    weakest_area ??= 'on_track';
    if (area.pct < worstPct) {
      worstPct = area.pct;
      weakest_area = area.key;
    }
  }

  // Performance trend: avg reps per exercise vs last week.
  // Encoded as up/stable/dropping so the rule's lexical >= 'stable' works.
  let weekly_performance_trend: WeeklyDerived['weekly_performance_trend'] = null;
  const thisReps = averageRepsByExercise(weekExercises);
  const prevReps = averageRepsByExercise(prevWeekExercises);
  const deltas: number[] = [];
  for (const [name, avg] of thisReps) {
    const prev = prevReps.get(name);
    if (prev !== undefined) deltas.push(avg - prev);
  }
  if (deltas.length > 0) {
    const avgDelta = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    weekly_performance_trend = avgDelta <= -2 ? 'dropping' : avgDelta >= 1 ? 'up' : 'stable';
  }

  return {
    weekly_sets_per_muscle,
    weekly_face_pulls: weekExercises.length > 0 || trainedDays > 0 ? facePullDays.size : null,
    weekly_weight_change_lbs,
    waist_change_inches,
    weekly_compliance_pct,
    weekly_performance_trend,
    weakest_area,
    missed_sessions: missed_training_dates?.length ?? null,
    missed_training_dates,
    latest_weight_lb: thisWeight ?? prevWeight,
  };
}

/** Interpolated "top priority" coaching message for the weekly summary view. */
export function weeklyPriorityMessage(
  weekly: WeeklyDerived,
  profile: Profile | null = null,
): string | null {
  if (weekly.weakest_area === null) return null;
  const rule = getRuleById('weekly_priority');
  if (!rule) return null;
  const targets = resolveTargets(profile);
  const timing = resolveMealTiming(profile);
  const context: EvalContext = {
    weakest_area: weekly.weakest_area,
    missed_sessions: weekly.missed_sessions,
    target_protein: targets.proteinG,
    target_protein_min: targets.proteinMinG,
    target_protein_max: targets.proteinMaxG,
    casein_target: timing.casein,
    snack_target: timing.snack3pm,
    caffeine_cutoff: timing.caffeineCutoff,
    abs: (n: number) => Math.abs(n),
  };
  return interpolate(rule.fail, context);
}

/**
 * Re-evaluate a week's daily logs against current profile/targets and reconcile
 * with stored recommendations (preserving manual dismissals and stored row ids).
 * Stale stored recommendations whose underlying daily log changed or now passes
 * are replaced with the fresh evaluation or omitted. `storedRecs` must be the
 * same week's rows: a manual dismissal hides its rule up to its own date.
 */
export function reconcileWeekRecommendations(
  weekLogs: DailyLog[],
  storedRecs: Recommendation[],
  weekly: WeeklyDerived,
  profile: Profile | null,
  options: {
    today?: string;
    activeSupplementSlugs?: ReadonlySet<string> | null;
  } = {},
): Recommendation[] {
  const today = options.today ?? localToday();
  const activeSlugs = options.activeSupplementSlugs ?? null;
  const storedByKey = new Map<string, Recommendation>();
  // Progress shows one card per rule (its latest failing day), and Dismiss
  // stores a row for that day only. A manual dismissal therefore covers the
  // rule on that day and every earlier day of the week; a later failure still
  // shows. Auto-resolved rows (passed=true) suppress nothing.
  const dismissedThrough = new Map<string, string>();
  for (const rec of storedRecs) {
    const key = `${rec.log_date}:${rec.rule_id}`;
    // Several rows can exist for one day and rule: a manual dismissal wins.
    const prior = storedByKey.get(key);
    if (!prior || !(!prior.passed && prior.dismissed)) storedByKey.set(key, rec);
    if (!rec.passed && rec.dismissed) {
      const through = dismissedThrough.get(rec.rule_id);
      if (!through || rec.log_date > through) dismissedThrough.set(rec.rule_id, rec.log_date);
    }
  }

  const byRule = new Map<string, Recommendation>();
  for (const log of weekLogs) {
    const results = evaluateDay(log, weekly, profile, today);
    for (const result of results) {
      if (result.status !== 'fail') continue;
      if (activeSlugs && !isSupplementRuleApplicable(result.rule.id, activeSlugs)) continue;
      const through = dismissedThrough.get(result.rule.id);
      if (through && log.log_date <= through) continue;
      const stored = storedByKey.get(`${log.log_date}:${result.rule.id}`);
      if (stored && !stored.passed && stored.dismissed) continue;
      const candidate: Recommendation = stored
        ? { ...stored, message: result.message, severity: result.rule.severity, passed: false }
        : {
            id: `live:${log.log_date}:${result.rule.id}`,
            user_id: log.user_id,
            log_date: log.log_date,
            rule_id: result.rule.id,
            message: result.message,
            severity: result.rule.severity,
            passed: false,
            dismissed: false,
            created_at: log.created_at,
          };
      const existing = byRule.get(result.rule.id);
      if (!existing || candidate.log_date > existing.log_date) {
        byRule.set(result.rule.id, candidate);
      }
    }
  }

  return [...byRule.values()].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
}

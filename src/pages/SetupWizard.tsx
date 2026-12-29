import { useEffect, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Check, Dumbbell, Loader2 } from 'lucide-react';
import { SignedInAs } from '~/components/SignedInAs';
import { useAuth } from '~/context/AuthContext';
import { getMyAccess } from '~/lib/access';
import { getProfile, savePreferredUnits, upsertProfile } from '~/lib/db';
import { validateBodyMetric } from '~/lib/body-metrics';
import { isProfileComplete } from '~/lib/profile-gate';
import {
  convertTyped,
  heightToCm,
  heightUnitLabel,
  weightToLb,
  weightUnitLabel,
  type UnitSystem,
} from '~/lib/units';

type Step = 1 | 2 | 3;

/** Raw input strings for every wizard field; converted to numbers on submit. */
interface SetupData {
  age: string;
  height_cm: string;
  weight_lb: string;
  bodyfat_pct: string;
  goal_bodyfat_pct: string;
  goal_weight_lb: string;
  training_years: string;
  training_time: string;
}

const EMPTY_DATA: SetupData = {
  age: '',
  height_cm: '',
  weight_lb: '',
  bodyfat_pct: '',
  goal_bodyfat_pct: '',
  goal_weight_lb: '',
  training_years: '',
  training_time: 'Morning',
};

const STEP_LABELS: Record<Step, string> = { 1: 'About You', 2: 'Stats', 3: 'Goals' };

/**
 * The wizard offers a friendly coarse choice, but training_time is stored as
 * HH:MM everywhere else (Settings time input, resolveMealTiming meal-slot
 * hints), so each choice maps to a representative time on save.
 */
const TRAINING_TIMES = ['Morning', 'Midday', 'Afternoon', 'Evening'] as const;
const TRAINING_TIME_HHMM: Record<(typeof TRAINING_TIMES)[number], string> = {
  Morning: '07:00',
  Midday: '11:00',
  Afternoon: '15:00',
  Evening: '18:00',
};

function trainingTimeToHHMM(choice: string): string | null {
  return TRAINING_TIME_HHMM[choice as (typeof TRAINING_TIMES)[number]] ?? null;
}

function toNum(value: string): number | null {
  return value.trim() === '' ? null : Number(value);
}

const displayHeightUnit = heightUnitLabel;
const displayWeightUnit = weightUnitLabel;

function toProfileHeightCm(value: string, units: UnitSystem): number | null {
  const n = toNum(value);
  if (n === null || Number.isNaN(n)) return n;
  return heightToCm(n, units);
}

function toProfileWeightLb(value: string, units: UnitSystem): number | null {
  const n = toNum(value);
  if (n === null || Number.isNaN(n)) return n;
  return weightToLb(n, units);
}

function Stepper({ step }: { step: Step }) {
  const steps: Step[] = [1, 2, 3];
  return (
    <div className="mb-8 flex items-start justify-center">
      {steps.map((n, i) => {
        const done = step > n;
        const current = step === n;
        return (
          <div key={n} className="flex items-start">
            {i > 0 && (
              <div
                className={`mt-4 h-0.5 w-10 sm:w-14 ${
                  step > n - 1 ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'
                }`}
                aria-hidden
              />
            )}
            <div className="flex w-16 flex-col items-center gap-1">
              <span
                className={`flex h-8 w-8 items-center justify-center rounded-full text-sm font-semibold ${
                  done
                    ? 'bg-emerald-700 text-white'
                    : current
                      ? 'border-2 border-emerald-500 bg-emerald-500/10 text-emerald-500'
                      : 'border-2 border-slate-300 text-slate-500 dark:border-slate-700 dark:text-slate-400'
                }`}
                aria-current={current ? 'step' : undefined}
              >
                {done ? <Check className="h-4 w-4" aria-hidden /> : n}
              </span>
              <span
                className={`text-center text-xs font-medium ${
                  done || current
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {STEP_LABELS[n]}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface SummaryRow {
  label: string;
  value: string;
}

function summaryRows(data: SetupData, units: UnitSystem): SummaryRow[] {
  const dash = '—';
  const show = (v: string, suffix = '') => (v.trim() === '' ? dash : `${v}${suffix}`);
  return [
    { label: 'Age', value: show(data.age) },
    { label: 'Height', value: show(data.height_cm, ` ${displayHeightUnit(units)}`) },
    { label: 'Training experience', value: show(data.training_years, ' yr') },
    { label: 'Trains at', value: data.training_time || dash },
    { label: 'Current weight', value: show(data.weight_lb, ` ${displayWeightUnit(units)}`) },
    { label: 'Body fat', value: show(data.bodyfat_pct, '%') },
    { label: 'Goal weight', value: show(data.goal_weight_lb, ` ${displayWeightUnit(units)}`) },
    { label: 'Goal body fat', value: show(data.goal_bodyfat_pct, '%') },
  ];
}

/**
 * One-time onboarding wizard at /setup. Lives outside the AuthGuard (no
 * NavBar), so it checks auth itself and bounces signed-out visitors to /login.
 */
export default function SetupWizard() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();

  const [step, setStep] = useState<Step>(1);
  const [data, setData] = useState<SetupData>(EMPTY_DATA);
  const [units, setUnits] = useState<UnitSystem>('us');
  const [errors, setErrors] = useState<Partial<Record<keyof SetupData, string>>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [alreadySetUp, setAlreadySetUp] = useState(false);
  const [locked, setLocked] = useState(false);

  // A finished profile must not be overwritten by revisiting /setup.
  useEffect(() => {
    if (!user) return;
    let active = true;
    getProfile(user.id)
      .then((p) => {
        if (active && isProfileComplete(p)) setAlreadySetUp(true);
      })
      .catch(() => {
        // Lookup failed: stay on the wizard; saving it again is the user's explicit choice.
      });
    // Outside AuthGuard, so /setup has to send an account without access to its waiting screen.
    getMyAccess()
      .then((access) => {
        if (active && access.status !== 'approved') setLocked(true);
      })
      .catch(() => {
        // Lookup failed: the database still refuses the save.
      });
    return () => {
      active = false;
    };
  }, [user]);

  if ((alreadySetUp || locked) && !saving) return <Navigate to="/" replace />;

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-emerald-500" aria-label="Loading" />
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;

  function set(field: keyof SetupData, value: string) {
    setData((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => ({ ...prev, [field]: undefined }));
  }

  function validateStep1(): boolean {
    const next: Partial<Record<keyof SetupData, string>> = {};
    const ageErr = validateBodyMetric('age', data.age, units, { required: true });
    if (ageErr) next.age = ageErr;
    const heightErr = validateBodyMetric('height', data.height_cm, units, { required: true });
    if (heightErr) next.height_cm = heightErr;
    const yearsErr = validateBodyMetric('trainingYears', data.training_years, units);
    if (yearsErr) next.training_years = yearsErr;
    setErrors(next);
    return Object.values(next).every((v) => !v);
  }

  function validateStep2(): boolean {
    const next: Partial<Record<keyof SetupData, string>> = {};
    const weightErr = validateBodyMetric('weight', data.weight_lb, units, { required: true });
    if (weightErr) next.weight_lb = weightErr;
    const bfErr = validateBodyMetric('bodyfat', data.bodyfat_pct, units, { required: true });
    if (bfErr) next.bodyfat_pct = bfErr;
    setErrors(next);
    return Object.values(next).every((v) => !v);
  }

  function validateStep3(): boolean {
    const next: Partial<Record<keyof SetupData, string>> = {};
    const goalWeightErr = validateBodyMetric('goalWeight', data.goal_weight_lb, units);
    if (goalWeightErr) next.goal_weight_lb = goalWeightErr;
    const goalBfErr = validateBodyMetric('goalBodyfat', data.goal_bodyfat_pct, units);
    if (goalBfErr) next.goal_bodyfat_pct = goalBfErr;
    setErrors(next);
    return Object.values(next).every((v) => !v);
  }

  /** Re-express anything already typed in the new system so the digits are never reinterpreted. */
  function handleUnitsChange(next: UnitSystem) {
    if (next === units) return;
    setData((prev) => ({
      ...prev,
      height_cm: convertTyped(prev.height_cm, 'height', units, next),
      weight_lb: convertTyped(prev.weight_lb, 'weight', units, next),
      goal_weight_lb: convertTyped(prev.goal_weight_lb, 'weight', units, next),
    }));
    setErrors({});
    setUnits(next);
  }

  function handleContinue() {
    if (step === 1 && validateStep1()) setStep(2);
    else if (step === 2 && validateStep2()) setStep(3);
  }

  async function handleFinish() {
    if (!user) return;
    if (!validateStep3()) return;
    setSaving(true);
    setSaveError(null);
    try {
      await upsertProfile({
        id: user.id,
        user_id: user.id,
        age: toNum(data.age),
        height_cm: toProfileHeightCm(data.height_cm, units),
        weight_lb: toProfileWeightLb(data.weight_lb, units),
        bodyfat_pct: toNum(data.bodyfat_pct),
        goal_bodyfat_pct: toNum(data.goal_bodyfat_pct),
        goal_weight_lb: toProfileWeightLb(data.goal_weight_lb, units),
        training_years: toNum(data.training_years),
        training_time: trainingTimeToHHMM(data.training_time),
      });
      await savePreferredUnits(user.id, units);
      // Navigate only after the profile actually saved; a failure keeps the
      // user (and their entered values) on the wizard with a retryable error.
      navigate('/macros');
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  }

  function fieldClass(field: keyof SetupData): string {
    return errors[field] ? 'field border-red-500 dark:border-red-500' : 'field';
  }

  function fieldError(field: keyof SetupData) {
    const message = errors[field];
    return message ? <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">{message}</p> : null;
  }

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10">
      <div className="mb-6 flex flex-col items-center gap-3 text-center">
        <span className="rounded-2xl bg-emerald-500/15 p-4">
          <Dumbbell className="h-9 w-9 text-emerald-500" aria-hidden />
        </span>
        <div>
          <h1 className="text-2xl font-bold">Set up your profile</h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            A few details so the coach can personalize your plan.
          </p>
        </div>
        <SignedInAs disabled={saving} />
      </div>

      <Stepper step={step} />

      <div className="mb-4 rounded-2xl border border-slate-200 bg-white p-3 dark:border-slate-700/60 dark:bg-slate-800">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Preferred units
        </p>
        <div className="grid grid-cols-2 gap-2" role="group" aria-label="Preferred units">
          {[
            { value: 'us', label: 'US', description: 'in + lb' },
            { value: 'metric', label: 'Metric', description: 'cm + kg' },
          ].map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => handleUnitsChange(option.value as UnitSystem)}
              aria-pressed={units === option.value}
              className={`rounded-xl border px-3 py-2 text-left transition-colors ${
                units === option.value
                  ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-200 dark:bg-slate-200 dark:text-slate-900'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
            >
              <span className="block text-sm font-semibold">{option.label}</span>
              <span className="block text-xs opacity-75">{option.description}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="card space-y-4">
        {step === 1 && (
          <>
            <div className="rounded-xl bg-emerald-500/10 p-3 text-sm text-emerald-900 dark:text-emerald-100">
              These fields set your calorie, protein, and meal-timing targets. You can change them
              later in More.
            </div>
            <div>
              <label htmlFor="setup-age" className="label">
                Age
              </label>
              <input
                id="setup-age"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={data.age}
                onChange={(e) => set('age', e.target.value)}
                placeholder="e.g. 35"
                className={fieldClass('age')}
              />
              {fieldError('age')}
            </div>
            <div>
              <label htmlFor="setup-height" className="label">
                Height ({displayHeightUnit(units)})
              </label>
              <input
                id="setup-height"
                type="number"
                inputMode="decimal"
                min={0}
                step="0.1"
                value={data.height_cm}
                onChange={(e) => set('height_cm', e.target.value)}
                placeholder={units === 'us' ? 'e.g. 72' : 'e.g. 178'}
                className={fieldClass('height_cm')}
              />
              {fieldError('height_cm')}
            </div>
            <div>
              <label htmlFor="setup-training-years" className="label">
                Training experience (years)
              </label>
              <input
                id="setup-training-years"
                type="number"
                inputMode="decimal"
                min={0}
                max={80}
                step="0.5"
                value={data.training_years}
                onChange={(e) => set('training_years', e.target.value)}
                placeholder="e.g. 2.5"
                className={fieldClass('training_years')}
              />
              {fieldError('training_years')}
            </div>
            <div>
              <label htmlFor="setup-training-time" className="label">
                I usually train:
              </label>
              <select
                id="setup-training-time"
                value={data.training_time}
                onChange={(e) => set('training_time', e.target.value)}
                className="field"
              >
                {TRAINING_TIMES.map((time) => (
                  <option key={time} value={time}>
                    {time}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" onClick={handleContinue} className="btn-primary">
              Continue
            </button>
          </>
        )}

        {step === 2 && (
          <>
            <div className="rounded-xl bg-emerald-500/10 p-3 text-sm text-emerald-900 dark:text-emerald-100">
              Current stats anchor today&apos;s targets. Goal stats help the coach keep the deficit
              conservative instead of chasing scale weight too aggressively.
            </div>
            <div>
              <label htmlFor="setup-weight" className="label">
                Current weight ({displayWeightUnit(units)})
              </label>
              <input
                id="setup-weight"
                type="number"
                inputMode="decimal"
                min={0}
                step="0.1"
                value={data.weight_lb}
                onChange={(e) => set('weight_lb', e.target.value)}
                placeholder={units === 'us' ? 'e.g. 212.4' : 'e.g. 96.3'}
                className={fieldClass('weight_lb')}
              />
              {fieldError('weight_lb')}
            </div>
            <div>
              <label htmlFor="setup-bodyfat" className="label">
                Body fat (%)
              </label>
              <input
                id="setup-bodyfat"
                type="number"
                inputMode="decimal"
                min={3}
                max={70}
                step="0.1"
                value={data.bodyfat_pct}
                onChange={(e) => set('bodyfat_pct', e.target.value)}
                placeholder="e.g. 24.5"
                className={fieldClass('bodyfat_pct')}
              />
              {fieldError('bodyfat_pct')}
            </div>
            <button type="button" onClick={handleContinue} className="btn-primary">
              Continue
            </button>
            <button
              type="button"
              onClick={() => setStep(1)}
              className="w-full text-center text-sm font-medium text-emerald-600 hover:underline dark:text-emerald-400"
            >
              Back to step 1
            </button>
          </>
        )}

        {step === 3 && (
          <>
            <div>
              <label htmlFor="setup-goal-weight" className="label">
                Goal weight ({displayWeightUnit(units)})
              </label>
              <input
                id="setup-goal-weight"
                type="number"
                inputMode="decimal"
                min={0}
                value={data.goal_weight_lb}
                onChange={(e) => set('goal_weight_lb', e.target.value)}
                placeholder={units === 'us' ? 'e.g. 190' : 'e.g. 86'}
                className={fieldClass('goal_weight_lb')}
              />
              {fieldError('goal_weight_lb')}
            </div>
            <div>
              <label htmlFor="setup-goal-bodyfat" className="label">
                Goal body fat (%)
              </label>
              <input
                id="setup-goal-bodyfat"
                type="number"
                inputMode="decimal"
                min={3}
                max={70}
                value={data.goal_bodyfat_pct}
                onChange={(e) => set('goal_bodyfat_pct', e.target.value)}
                placeholder="e.g. 15"
                className={fieldClass('goal_bodyfat_pct')}
              />
              {fieldError('goal_bodyfat_pct')}
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-900/50">
              <h2 className="mb-2 text-sm font-semibold">Summary</h2>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
                {summaryRows(data, units).map((row) => (
                  <div key={row.label}>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">{row.label}</dt>
                    <dd className="text-sm font-medium">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </div>

            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-950 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-100">
              <h2 className="mb-1 font-semibold">Your first-day loop</h2>
              <ol className="ml-4 list-decimal space-y-1">
                <li>Log one meal so macro targets become useful.</li>
                <li>Open Workout and start today&apos;s session or a blank workout.</li>
                <li>Check Home for the first coaching recommendation.</li>
              </ol>
            </div>

            {saveError && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                Couldn&apos;t save your profile: {saveError}. Your answers are still here — tap
                &ldquo;Start first log&rdquo; to try again.
              </p>
            )}

            <button
              type="button"
              onClick={() => void handleFinish()}
              disabled={saving}
              className="btn-primary"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              Start first log
            </button>
            <button
              type="button"
              onClick={() => setStep(2)}
              disabled={saving}
              className="w-full text-center text-sm font-medium text-emerald-600 hover:underline disabled:opacity-50 dark:text-emerald-400"
            >
              Back to step 2
            </button>
          </>
        )}
      </div>
    </div>
  );
}

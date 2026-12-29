import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bell, ChevronRight, Loader2, LogOut, Moon, Pill, UserRound } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { getPreferredUnits, getProfile, savePreferredUnits, upsertProfile } from '~/lib/db';
import { validateBodyMetric, type BodyMetricField } from '~/lib/body-metrics';
import {
  convertTyped,
  heightFromCm,
  heightToCm,
  heightUnitLabel,
  weightFromLb,
  weightToLb,
  weightUnitLabel,
  type UnitSystem,
} from '~/lib/units';
import {
  DEFAULT_REMINDER_PREFS,
  getNotificationPermission,
  getReminderPrefs,
  isNotificationSupported,
  requestReminderPermission,
  saveReminderPrefs,
  subscribeToReminderPrefs,
  type ReminderCategory,
  type ReminderPrefs,
} from '~/lib/reminders';
import { applyTheme, getStoredTheme, type Theme } from '~/lib/theme';
import type { Profile } from '~/lib/types';
import { PageHeader } from '~/components/PageHeader';
import { downloadTrainingCsv } from '~/lib/export';
import { friendlyErrorMessage, logTechnicalError } from '~/lib/user-errors';
import { deleteOwnAccount } from '~/lib/plan-repo';
import {
  ACCOUNT_DELETED_CLEANUP_WARNING,
  ACCOUNT_DELETED_NOTICE,
  clearDeletedAccountDeviceData,
  setPostLogoutNotice,
} from '~/lib/account-device-data';
import { ApprovalsLink } from '~/components/ApprovalsLink';
import { ToggleRow } from '~/components/ToggleRow';

const REMINDER_CATEGORY_LABELS: Record<ReminderCategory, string> = {
  training: 'Training time',
  snack: 'Afternoon snack',
  caffeine: 'Caffeine cutoff',
  bedtime: 'Bedtime wind-down',
};

const COACHING_HABIT_OPTIONS = [
  {
    key: 'habit_casein',
    label: 'Pre-bed casein',
    description: 'Score pre-sleep casein protein in daily coaching and weekly compliance',
  },
  {
    key: 'habit_snack_3pm',
    label: '3pm snack',
    description: 'Score a mid-afternoon protein-fiber snack',
  },
  {
    key: 'habit_caffeine_cutoff',
    label: 'Caffeine cutoff',
    description: 'Score last caffeine time against your sleep cutoff',
  },
] as const;

function toStr(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function toNum(value: string): number | null {
  return value.trim() === '' ? null : Number(value);
}

function toCanonical(value: string, convert: (n: number) => number): number | null {
  const n = toNum(value);
  return n === null || Number.isNaN(n) ? n : convert(n);
}

// Stable empty array: a fresh [] on every load would re-render in a loop when
// the auth user object is not referentially stable.
const NO_FLAGS: string[] = [];

type CanonicalField = 'height' | 'weight' | 'goalWeight';
const UNTOUCHED: Record<CanonicalField, boolean> = { height: false, weight: false, goalWeight: false };

export default function Settings() {
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  const { setProfile: setSharedProfile } = useProfile();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  // While the stored profile is unknown the editor is not shown at all: saving
  // its blank fields would erase the real values.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [theme, setTheme] = useState<Theme>(getStoredTheme());
  const [reminderPrefs, setReminderPrefs] = useState<ReminderPrefs>(DEFAULT_REMINDER_PREFS);
  const [reminderError, setReminderError] = useState<string | null>(null);

  const [units, setUnits] = useState<UnitSystem>('us');
  const [unitsStatus, setUnitsStatus] = useState<
    { kind: 'idle' } | { kind: 'saved' } | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const unitsRequestRef = useRef(0);
  // user_settings upserts run one at a time, in toggle order, so a slower
  // earlier request can never overwrite a later choice.
  const unitsChainRef = useRef<Promise<unknown>>(Promise.resolve());
  // Height/weight/goal weight the user has not edited since load keep the
  // stored canonical value: re-render it on a unit toggle and send it back
  // unchanged on save, so 180 lb never drifts to 179.9 lb via 81.6 kg.
  const [touched, setTouched] = useState<Record<CanonicalField, boolean>>(UNTOUCHED);

  const [age, setAge] = useState('');
  const [height, setHeight] = useState('');
  const [weight, setWeight] = useState('');
  const [bodyfat, setBodyfat] = useState('');
  const [goalWeight, setGoalWeight] = useState('');
  const [goalBodyfat, setGoalBodyfat] = useState('');
  const [trainingYears, setTrainingYears] = useState('');
  const [trainingTime, setTrainingTime] = useState('');
  const [flags, setFlags] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<BodyMetricField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [accountDeleted, setAccountDeleted] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  // Keyed by id, not the user object: a token refresh hands out a new object,
  // and reloading then would replace whatever the user is typing.
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    Promise.all([getProfile(userId), getPreferredUnits(userId)])
      .then(([data, preferred]) => {
        if (!active) return;
        setProfile(data);
        setFlags(data?.coaching_flags ?? NO_FLAGS);
        setUnits(preferred);
        // The database stores cm and lb; show them in the user's own units.
        setAge(toStr(data?.age));
        setHeight(toStr(data?.height_cm == null ? null : heightFromCm(data.height_cm, preferred)));
        setWeight(toStr(data?.weight_lb == null ? null : weightFromLb(data.weight_lb, preferred)));
        setBodyfat(toStr(data?.bodyfat_pct));
        setGoalWeight(
          toStr(data?.goal_weight_lb == null ? null : weightFromLb(data.goal_weight_lb, preferred)),
        );
        setGoalBodyfat(toStr(data?.goal_bodyfat_pct));
        setTrainingYears(toStr(data?.training_years));
        setTrainingTime(data?.training_time ? data.training_time.slice(0, 5) : '');
        setTouched(UNTOUCHED);
      })
      .catch((e: unknown) => {
        if (!active) return;
        logTechnicalError('settings-profile-load', e);
        setLoadError(friendlyErrorMessage(e, 'load'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [userId, loadAttempt]);

  useEffect(() => {
    if (!userId) return;
    const load = () => setReminderPrefs(getReminderPrefs(userId));
    load();
    return subscribeToReminderPrefs(userId, load);
  }, [userId]);

  async function handleReminderMasterToggle(nextEnabled: boolean) {
    if (!user) return;
    setReminderError(null);
    if (!nextEnabled) {
      const next = { ...getReminderPrefs(user.id), enabled: false };
      setReminderPrefs(next);
      saveReminderPrefs(user.id, next);
      return;
    }
    if (!isNotificationSupported()) {
      setReminderError('This browser does not support notifications.');
      return;
    }
    const permission =
      getNotificationPermission() === 'granted'
        ? 'granted'
        : await requestReminderPermission();
    if (permission !== 'granted') {
      setReminderError('Notifications are blocked — allow them in your browser/device settings to enable reminders.');
      return;
    }
    const next = { ...getReminderPrefs(user.id), enabled: true };
    setReminderPrefs(next);
    saveReminderPrefs(user.id, next);
  }

  function handleReminderCategoryToggle(category: ReminderCategory, checked: boolean) {
    if (!user) return;
    // Start from what is stored: another tab may have changed it since this render.
    const current = getReminderPrefs(user.id);
    const next = { ...current, categories: { ...current.categories, [category]: checked } };
    setReminderPrefs(next);
    saveReminderPrefs(user.id, next);
  }

  function handleThemeChange(dark: boolean) {
    const next: Theme = dark ? 'dark' : 'light';
    setTheme(next);
    applyTheme(next);
  }

  function queueUnitsSave(userId: string, value: UnitSystem): Promise<void> {
    const run = unitsChainRef.current
      .catch(() => undefined)
      .then(() => savePreferredUnits(userId, value));
    unitsChainRef.current = run;
    return run;
  }

  async function handleUnitsChange(next: UnitSystem) {
    if (next === units) return;
    // Untouched fields re-render from the stored canonical value; only
    // typed-but-unsaved edits are converted.
    setHeight((v) =>
      touched.height || profile?.height_cm == null
        ? convertTyped(v, 'height', units, next)
        : String(heightFromCm(profile.height_cm, next)),
    );
    setWeight((v) =>
      touched.weight || profile?.weight_lb == null
        ? convertTyped(v, 'weight', units, next)
        : String(weightFromLb(profile.weight_lb, next)),
    );
    setGoalWeight((v) =>
      touched.goalWeight || profile?.goal_weight_lb == null
        ? convertTyped(v, 'weight', units, next)
        : String(weightFromLb(profile.goal_weight_lb, next)),
    );
    setFieldErrors((prev) => ({
      ...prev,
      height: undefined,
      weight: undefined,
      goalWeight: undefined,
    }));
    setUnits(next);
    if (!user) return;
    const reqId = ++unitsRequestRef.current;
    setUnitsStatus({ kind: 'idle' });
    try {
      await queueUnitsSave(user.id, next);
      if (unitsRequestRef.current === reqId) {
        setUnitsStatus({ kind: 'saved' });
      }
    } catch (e) {
      if (unitsRequestRef.current === reqId) {
        setUnitsStatus({
          kind: 'error',
          message: e instanceof Error ? e.message : 'Failed to save unit preference',
        });
      }
    }
  }

  function clearFieldError(field: BodyMetricField) {
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
  }

  function validateAll(): boolean {
    const next: Partial<Record<BodyMetricField, string>> = {};
    const checks: Array<[BodyMetricField, string]> = [
      ['age', age],
      ['height', height],
      ['weight', weight],
      ['bodyfat', bodyfat],
      ['goalWeight', goalWeight],
      ['goalBodyfat', goalBodyfat],
      ['trainingYears', trainingYears],
    ];
    for (const [field, value] of checks) {
      const msg = validateBodyMetric(field, value, units);
      if (msg) next[field] = msg;
    }
    setFieldErrors(next);
    return Object.keys(next).length === 0;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || loading || loadError) return;
    setSaved(false);
    setError(null);
    if (!validateAll()) return;

    setSaving(true);
    try {
      const hasCoachingFlagsColumn =
        profile != null && 'coaching_flags' in profile && profile.coaching_flags !== undefined;
      // Untouched fields send the stored canonical value back unchanged.
      const canonical = (
        field: CanonicalField,
        display: string,
        stored: number | null | undefined,
        convert: (n: number) => number,
      ): number | null =>
        touched[field] || profile == null ? toCanonical(display, convert) : (stored ?? null);
      const updated = await upsertProfile({
        id: user.id,
        user_id: user.id,
        age: toNum(age),
        height_cm: canonical('height', height, profile?.height_cm, (n) => heightToCm(n, units)),
        weight_lb: canonical('weight', weight, profile?.weight_lb, (n) => weightToLb(n, units)),
        bodyfat_pct: toNum(bodyfat),
        goal_bodyfat_pct: toNum(goalBodyfat),
        goal_weight_lb: canonical('goalWeight', goalWeight, profile?.goal_weight_lb, (n) =>
          weightToLb(n, units),
        ),
        training_years: toNum(trainingYears),
        training_time: trainingTime.trim() === '' ? null : trainingTime,
        // Only sent once migration 026 exists (the loaded row carries the column).
        ...(hasCoachingFlagsColumn ? { coaching_flags: flags } : {}),
      });
      await queueUnitsSave(user.id, units);
      setProfile(updated);
      setSharedProfile(updated);
      setTouched(UNTOUCHED);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  }

  async function handleSignOut(scope: 'local' | 'global') {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut(scope);
      navigate('/login');
    } catch (e) {
      setSignOutError(
        e instanceof Error
          ? e.message
          : 'Could not log out right now. Check your connection and try again.',
      );
    } finally {
      setSigningOut(false);
    }
  }

  async function handleDeleteAccount() {
    if (!user || deleteConfirm !== 'DELETE' || deleting || accountDeleted) return;
    setDeleting(true);
    setAccountError(null);
    setAccountNotice(null);
    try {
      await deleteOwnAccount(user.id);
    } catch (e) {
      setAccountError(
        e instanceof Error
          ? e.message
          : 'Could not delete your account right now. Check your connection and try again.',
      );
      setDeleting(false);
      return;
    }

    // Server erasure is confirmed. Clean device data and sign out separately so
    // a browser-storage failure never turns a deleted account into a retry error.
    setAccountDeleted(true);
    const cleanup = clearDeletedAccountDeviceData(user.id);
    if (cleanup.disposition !== 'cleared') {
      setAccountNotice(ACCOUNT_DELETED_CLEANUP_WARNING);
      setPostLogoutNotice(ACCOUNT_DELETED_CLEANUP_WARNING, 'warning');
    } else {
      setPostLogoutNotice(ACCOUNT_DELETED_NOTICE, 'info');
    }

    try {
      await signOut('local');
    } catch {
      // Account is already erased on the server; still leave the signed-in view.
    }
    // A late autosave or offline flush can rewrite a per-user key while auth
    // tears down; clean once more now that nothing signed in can write.
    clearDeletedAccountDeviceData(user.id);
    setDeleting(false);
    navigate('/login', { replace: true });
  }

  const hasCoachingFlagsColumn =
    profile != null && 'coaching_flags' in profile && profile.coaching_flags !== undefined;

  function renderFieldError(field: BodyMetricField) {
    const msg = fieldErrors[field];
    return msg ? (
      <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
        {msg}
      </p>
    ) : null;
  }

  function inputClass(field: BodyMetricField): string {
    return fieldErrors[field] ? 'field border-red-500 dark:border-red-500' : 'field';
  }

  return (
    <div>
      <PageHeader title="More" />

      <section className="card mb-4" aria-label="Account">
        <div className="mb-1 flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15">
            <UserRound className="h-5 w-5 text-emerald-500" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{user?.email ?? 'Signed in'}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {loading
                ? 'Loading…'
                : loadError
                  ? 'Profile not loaded'
                  : profile
                    ? 'Profile loaded'
                    : 'No profile yet'}
            </p>
          </div>
        </div>
      </section>

      <section className="mb-4" aria-label="Appearance">
        <h2 className="section-title">Appearance</h2>
        <ToggleRow
          label="Dark mode"
          description="Slate theme tuned for evening logging"
          checked={theme === 'dark'}
          onChange={handleThemeChange}
          icon={<Moon className="h-5 w-5" aria-hidden />}
        />
      </section>

      <section className="mb-4" aria-label="Reminders">
        <h2 className="section-title">Coach reminders</h2>
        <ToggleRow
          label="Reminders"
          description="Nudges for training, snacks, caffeine cutoff, and bedtime — only while the app is open"
          checked={reminderPrefs.enabled}
          onChange={(checked) => void handleReminderMasterToggle(checked)}
          icon={<Bell className="h-5 w-5" aria-hidden />}
        />
        {reminderError && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{reminderError}</p>}
        {reminderPrefs.enabled && (
          <div className="mt-2 space-y-2">
            {(Object.keys(REMINDER_CATEGORY_LABELS) as ReminderCategory[]).map((category) => (
              <ToggleRow
                key={category}
                label={REMINDER_CATEGORY_LABELS[category]}
                checked={reminderPrefs.categories[category]}
                onChange={(checked) => handleReminderCategoryToggle(category, checked)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="mb-4" aria-label="Tools">
        <h2 className="section-title">Tools</h2>
        <ApprovalsLink />
        <Link to="/routines" className="card mb-2 flex w-full items-center gap-3">
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Weekly routines</span>
            <span className="block text-xs text-slate-500 dark:text-slate-400">
              Preset workout templates
            </span>
          </span>
          <ChevronRight className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
        </Link>
        <Link to="/settings/supplements" className="card flex w-full items-center gap-3">
          <span className="shrink-0 text-slate-500 dark:text-slate-400">
            <Pill className="h-5 w-5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Supplements</span>
            <span className="block text-xs text-slate-500 dark:text-slate-400">
              Manage your supplement list
            </span>
          </span>
          <ChevronRight className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
        </Link>
      </section>

      {loadError ? (
        <section className="card mb-4" aria-label="Profile">
          <h2 className="section-title">Profile</h2>
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {loadError}
          </p>
          <button type="button" onClick={() => setLoadAttempt((n) => n + 1)} className="btn-primary">
            Retry
          </button>
        </section>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="mb-4" aria-label="Profile editor">
          <h2 className="section-title">Profile</h2>
          <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
            Targets, meal timing, and coaching rules use these values.
          </p>
          <div className="card">
            <div className="mb-4" role="group" aria-label="Preferred units">
              <p className="label">Units</p>
              <div className="grid grid-cols-2 gap-2">
                {([
                  { value: 'us', label: 'US (in, lb)' },
                  { value: 'metric', label: 'Metric (cm, kg)' },
                ] as const).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => void handleUnitsChange(option.value)}
                    aria-pressed={units === option.value}
                    className={`rounded-xl border px-3 py-2 text-sm transition-colors ${
                      units === option.value
                        ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-200 dark:bg-slate-200 dark:text-slate-900'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p
                role="status"
                aria-live="polite"
                aria-label="Units save status"
                className={`text-xs text-emerald-600 dark:text-emerald-400 ${
                  unitsStatus.kind === 'saved' ? 'mt-1.5' : ''
                }`}
              >
                {unitsStatus.kind === 'saved' ? 'Unit preference saved.' : ''}
              </p>
              {unitsStatus.kind === 'error' && (
                <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">
                  Could not save unit preference: {unitsStatus.message}
                </p>
              )}
            </div>
            <div className="mb-4 grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="settings-age" className="label">
                Age
              </label>
              <input
                id="settings-age"
                type="number"
                min={13}
                max={100}
                value={age}
                onChange={(e) => {
                  setAge(e.target.value);
                  clearFieldError('age');
                }}
                className={inputClass('age')}
              />
              {renderFieldError('age')}
            </div>
            <div>
              <label htmlFor="settings-height" className="label">
                Height ({heightUnitLabel(units)})
              </label>
              <input
                id="settings-height"
                type="number"
                step="0.1"
                value={height}
                onChange={(e) => {
                  setHeight(e.target.value);
                  setTouched((prev) => (prev.height ? prev : { ...prev, height: true }));
                  clearFieldError('height');
                }}
                className={inputClass('height')}
              />
              {renderFieldError('height')}
            </div>
            <div>
              <label htmlFor="settings-weight" className="label">
                Weight ({weightUnitLabel(units)})
              </label>
              <input
                id="settings-weight"
                type="number"
                step="0.1"
                value={weight}
                onChange={(e) => {
                  setWeight(e.target.value);
                  setTouched((prev) => (prev.weight ? prev : { ...prev, weight: true }));
                  clearFieldError('weight');
                }}
                className={inputClass('weight')}
              />
              {renderFieldError('weight')}
            </div>
            <div>
              <label htmlFor="settings-bodyfat" className="label">
                Body fat (%)
              </label>
              <input
                id="settings-bodyfat"
                type="number"
                min={3}
                max={70}
                step="0.1"
                value={bodyfat}
                onChange={(e) => {
                  setBodyfat(e.target.value);
                  clearFieldError('bodyfat');
                }}
                className={inputClass('bodyfat')}
              />
              {renderFieldError('bodyfat')}
            </div>
            <div>
              <label htmlFor="settings-goal-weight" className="label">
                Goal weight ({weightUnitLabel(units)})
              </label>
              <input
                id="settings-goal-weight"
                type="number"
                step="0.1"
                value={goalWeight}
                onChange={(e) => {
                  setGoalWeight(e.target.value);
                  setTouched((prev) => (prev.goalWeight ? prev : { ...prev, goalWeight: true }));
                  clearFieldError('goalWeight');
                }}
                className={inputClass('goalWeight')}
              />
              {renderFieldError('goalWeight')}
            </div>
            <div>
              <label htmlFor="settings-goal-bf" className="label">
                Goal body fat (%)
              </label>
              <input
                id="settings-goal-bf"
                type="number"
                min={3}
                max={70}
                step="0.1"
                value={goalBodyfat}
                onChange={(e) => {
                  setGoalBodyfat(e.target.value);
                  clearFieldError('goalBodyfat');
                }}
                className={inputClass('goalBodyfat')}
              />
              {renderFieldError('goalBodyfat')}
            </div>
            <div>
              <label htmlFor="settings-years" className="label">
                Training years
              </label>
              <input
                id="settings-years"
                type="number"
                min={0}
                max={80}
                step="0.5"
                value={trainingYears}
                onChange={(e) => {
                  setTrainingYears(e.target.value);
                  clearFieldError('trainingYears');
                }}
                className={inputClass('trainingYears')}
              />
              {renderFieldError('trainingYears')}
            </div>
            <div>
              <label htmlFor="settings-training-time" className="label">
                Training time
              </label>
              <input
                id="settings-training-time"
                type="time"
                value={trainingTime}
                onChange={(e) => setTrainingTime(e.target.value)}
                className="field"
              />
            </div>
            </div>
            {hasCoachingFlagsColumn && (
              <>
                <fieldset className="mb-4">
                  <legend className="label">Joint limitations</legend>
                  <p className="mb-2 text-sm text-slate-500 dark:text-slate-400">
                    Turns on extra coaching rules that steer you away from risky lifts.
                  </p>
                  {[
                    { key: 'knee_limited', label: 'Knee limitation (avoid barbell squats)' },
                    { key: 'shoulder_limited', label: 'Shoulder limitation (avoid barbell overhead press)' },
                  ].map(({ key, label }) => (
                    <label key={key} className="flex min-h-11 items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        className="h-5 w-5"
                        checked={flags.includes(key)}
                        onChange={(e) =>
                          setFlags((prev) => (e.target.checked ? [...prev, key] : prev.filter((f) => f !== key)))
                        }
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>

                <fieldset className="mb-4 space-y-2">
                  <legend className="label">Optional coaching habits</legend>
                  <p className="mb-2 text-sm text-slate-500 dark:text-slate-400">
                    Score these habits in your daily coaching and weekly compliance.
                  </p>
                  {COACHING_HABIT_OPTIONS.map(({ key, label, description }) => (
                    <ToggleRow
                      key={key}
                      label={label}
                      description={description}
                      checked={flags.includes(key)}
                      onChange={(checked) =>
                        setFlags((prev) =>
                          checked
                            ? prev.includes(key)
                              ? prev
                              : [...prev, key]
                            : prev.filter((f) => f !== key),
                        )
                      }
                    />
                  ))}
                </fieldset>
              </>
            )}
            {error && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
            <p
              role="status"
              aria-live="polite"
              aria-label="Profile save status"
              className={`text-sm text-emerald-600 dark:text-emerald-400 ${saved && !error ? 'mb-3' : ''}`}
            >
              {saved && !error ? 'Profile updated.' : ''}
            </p>
            <button type="submit" disabled={saving || loading} className="btn-primary">
              {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              Save profile
            </button>
          </div>
        </form>
      )}

      <section className="card mb-4" aria-label="Data controls">
        <h2 className="section-title">Your data</h2>
        <button
          type="button"
          className="btn-primary mb-3"
          onClick={() => {
            if (!user) return;
            void downloadTrainingCsv(user.id).catch((e: unknown) =>
              setAccountError(e instanceof Error ? e.message : 'Export failed'),
            );
          }}
        >
          Export CSV
        </button>
        <label className="label" htmlFor="delete-account">
          Type DELETE to remove the account
        </label>
        <input
          id="delete-account"
          className="field mb-2"
          value={deleteConfirm}
          onChange={(e) => setDeleteConfirm(e.target.value)}
        />
        {accountError && <p role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">{accountError}</p>}
        {accountNotice && (
          <p role="status" className="mb-2 text-sm text-amber-700 dark:text-amber-300">
            {accountNotice}
          </p>
        )}
        <button
          type="button"
          disabled={deleteConfirm !== 'DELETE' || deleting || accountDeleted}
          className="flex w-full items-center justify-center gap-2 rounded-xl border border-red-300 py-3 text-sm font-semibold text-red-600 disabled:opacity-50 dark:border-red-500/40 dark:text-red-400"
          onClick={() => void handleDeleteAccount()}
        >
          {deleting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {deleting ? 'Deleting account…' : 'Delete account'}
        </button>
      </section>

      <div className="space-y-2">
        {signOutError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {signOutError}
          </p>
        )}
        <button
          type="button"
          disabled={signingOut}
          onClick={() => void handleSignOut('local')}
          className="flex w-full items-center justify-center gap-2 rounded-xl border border-red-300 py-3 text-base font-semibold text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-500/10"
        >
          <LogOut className="h-4 w-4" aria-hidden />
          Log out
        </button>
        <p className="text-center text-xs text-slate-500 dark:text-slate-400">
          Signs out on this device only.
        </p>
        <button
          type="button"
          disabled={signingOut}
          onClick={() => void handleSignOut('global')}
          className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          Log out everywhere
        </button>
        <p className="text-center text-xs text-slate-500 dark:text-slate-400">
          Signs you out here now and on your other devices within the hour.
        </p>
      </div>
    </div>
  );
}

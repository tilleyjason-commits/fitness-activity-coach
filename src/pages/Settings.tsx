import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bell, ChevronRight, Loader2, LogOut, Moon, Pill, UserRound } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { getPreferredUnits, getProfile, savePreferredUnits, upsertProfile } from '~/lib/db';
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
  type ReminderCategory,
  type ReminderPrefs,
} from '~/lib/reminders';
import { applyTheme, getStoredTheme, type Theme } from '~/lib/theme';
import type { Profile } from '~/lib/types';
import { PageHeader } from '~/components/PageHeader';
import { downloadTrainingCsv } from '~/lib/export';
import { deleteOwnAccount } from '~/lib/plan-repo';
import {
  ACCOUNT_DELETED_CLEANUP_WARNING,
  ACCOUNT_DELETED_NOTICE,
  clearDeletedAccountDeviceData,
  setPostLogoutNotice,
} from '~/lib/account-device-data';
import { ToggleRow } from '~/components/ToggleRow';

const REMINDER_CATEGORY_LABELS: Record<ReminderCategory, string> = {
  training: 'Training time',
  snack: 'Afternoon snack',
  caffeine: 'Caffeine cutoff',
  bedtime: 'Bedtime wind-down',
};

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

export default function Settings() {
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  const { setProfile: setSharedProfile } = useProfile();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [theme, setTheme] = useState<Theme>(getStoredTheme());
  const [reminderPrefs, setReminderPrefs] = useState<ReminderPrefs>(DEFAULT_REMINDER_PREFS);
  const [reminderError, setReminderError] = useState<string | null>(null);

  const [units, setUnits] = useState<UnitSystem>('us');
  const [age, setAge] = useState('');
  const [height, setHeight] = useState('');
  const [weight, setWeight] = useState('');
  const [bodyfat, setBodyfat] = useState('');
  const [goalWeight, setGoalWeight] = useState('');
  const [goalBodyfat, setGoalBodyfat] = useState('');
  const [trainingYears, setTrainingYears] = useState('');
  const [trainingTime, setTrainingTime] = useState('11:00');
  const [flags, setFlags] = useState<string[]>([]);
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

  useEffect(() => {
    if (!user) return;
    let active = true;
    Promise.all([getProfile(user.id), getPreferredUnits(user.id)])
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
        setTrainingTime((data?.training_time ?? '11:00').slice(0, 5));
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : 'Failed to load profile');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  // user.id (not the user object) — getReminderPrefs returns a freshly
  // parsed object once real prefs exist, so an object-identity dependency on
  // a `user` value that isn't reference-stable across renders would never
  // stop re-firing (see the equivalent fix in MacroTrackerPage.tsx).
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    setReminderPrefs(getReminderPrefs(userId));
  }, [userId]);

  async function handleReminderMasterToggle(nextEnabled: boolean) {
    if (!user) return;
    setReminderError(null);
    if (!nextEnabled) {
      const next = { ...reminderPrefs, enabled: false };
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
    const next = { ...reminderPrefs, enabled: true };
    setReminderPrefs(next);
    saveReminderPrefs(user.id, next);
  }

  function handleReminderCategoryToggle(category: ReminderCategory, checked: boolean) {
    if (!user) return;
    const next = { ...reminderPrefs, categories: { ...reminderPrefs.categories, [category]: checked } };
    setReminderPrefs(next);
    saveReminderPrefs(user.id, next);
  }

  function handleThemeChange(dark: boolean) {
    const next: Theme = dark ? 'dark' : 'light';
    setTheme(next);
    applyTheme(next);
  }

  function handleUnitsChange(next: UnitSystem) {
    if (next === units) return;
    setHeight((v) => convertTyped(v, 'height', units, next));
    setWeight((v) => convertTyped(v, 'weight', units, next));
    setGoalWeight((v) => convertTyped(v, 'weight', units, next));
    setUnits(next);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user) return;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const updated = await upsertProfile({
        id: user.id,
        user_id: user.id,
        age: toNum(age),
        height_cm: toCanonical(height, (n) => heightToCm(n, units)),
        weight_lb: toCanonical(weight, (n) => weightToLb(n, units)),
        bodyfat_pct: toNum(bodyfat),
        goal_bodyfat_pct: toNum(goalBodyfat),
        goal_weight_lb: toCanonical(goalWeight, (n) => weightToLb(n, units)),
        training_years: toNum(trainingYears),
        training_time: trainingTime.trim() === '' ? null : trainingTime,
        // Only sent once migration 026 exists (the loaded row carries the column).
        ...(profile && 'coaching_flags' in profile ? { coaching_flags: flags } : {}),
      });
      await savePreferredUnits(user.id, units);
      setProfile(updated);
      setSharedProfile(updated);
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
              {profile ? 'Profile loaded' : loading ? 'Loading…' : 'No profile yet'}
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

      <form onSubmit={handleSubmit} className="mb-4" aria-label="Profile editor">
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
                  onClick={() => handleUnitsChange(option.value)}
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
          </div>
          <div className="mb-4 grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="settings-age" className="label">
              Age
            </label>
            <input
              id="settings-age"
              type="number"
              min={0}
              value={age}
              onChange={(e) => setAge(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-height" className="label">
              Height ({heightUnitLabel(units)})
            </label>
            <input
              id="settings-height"
              type="number"
              min={0}
              step="0.1"
              value={height}
              onChange={(e) => setHeight(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-weight" className="label">
              Weight ({weightUnitLabel(units)})
            </label>
            <input
              id="settings-weight"
              type="number"
              min={0}
              step="0.1"
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-bodyfat" className="label">
              Body fat (%)
            </label>
            <input
              id="settings-bodyfat"
              type="number"
              min={0}
              max={60}
              step="0.1"
              value={bodyfat}
              onChange={(e) => setBodyfat(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-goal-weight" className="label">
              Goal weight ({weightUnitLabel(units)})
            </label>
            <input
              id="settings-goal-weight"
              type="number"
              min={0}
              step="0.1"
              value={goalWeight}
              onChange={(e) => setGoalWeight(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-goal-bf" className="label">
              Goal body fat (%)
            </label>
            <input
              id="settings-goal-bf"
              type="number"
              min={0}
              max={60}
              step="0.1"
              value={goalBodyfat}
              onChange={(e) => setGoalBodyfat(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label htmlFor="settings-years" className="label">
              Training years
            </label>
            <input
              id="settings-years"
              type="number"
              min={0}
              step="0.5"
              value={trainingYears}
              onChange={(e) => setTrainingYears(e.target.value)}
              className="field"
            />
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
          {profile && 'coaching_flags' in profile && (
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
          )}
          {error && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
          {saved && !error && (
            <p className="mb-3 text-sm text-emerald-600 dark:text-emerald-400">Profile updated.</p>
          )}
          <button type="submit" disabled={saving || loading} className="btn-primary">
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            Save profile
          </button>
        </div>
      </form>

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

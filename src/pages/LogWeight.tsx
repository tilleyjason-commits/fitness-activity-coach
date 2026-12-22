import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { format, parseISO } from 'date-fns';
import { CalendarDays, Loader2, Scale } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { useDailyLog } from '~/hooks/useDailyLog';
import { useEditedFields } from '~/hooks/useEditedFields';
import { getPreferredUnits, getProfile, getRecentWeighIns } from '~/lib/db';
import { validateBodyMetric } from '~/lib/body-metrics';
import {
  waistFromInches,
  waistToInches,
  waistUnitLabel,
  weightFromLb,
  weightToLb,
  weightUnitLabel,
  round1,
  type UnitSystem,
} from '~/lib/units';
import type { DailyLog, Profile } from '~/lib/types';
import { DailyFormNotice } from '~/components/DailyFormNotice';
import { PageHeader } from '~/components/PageHeader';

function toStr(value: number | null): string {
  return value === null ? '' : String(value);
}

function toNum(value: string): number | null {
  return value.trim() === '' ? null : Number(value);
}

export default function LogWeight() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const today = format(new Date(), 'yyyy-MM-dd');
  const [date, setDate] = useState(today);
  const { log, loading, saving, error, loadError, save, reload } = useDailyLog(date);
  const { markEdited, isEdited, nothingToSave, setNothingToSave } = useEditedFields<'weight' | 'waist'>();

  const [units, setUnits] = useState<UnitSystem>('us');
  const [weight, setWeight] = useState('');
  const [weightError, setWeightError] = useState<string | null>(null);
  const [waist, setWaist] = useState('');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [previous, setPrevious] = useState<DailyLog | null>(null);

  const isSunday = format(parseISO(date), 'EEEE') === 'Sunday';

  useEffect(() => {
    if (!user) return;
    getPreferredUnits(user.id)
      .then(setUnits)
      .catch(() => setUnits('us'));
    getProfile(user.id)
      .then(setProfile)
      .catch(() => setProfile(null));
    getRecentWeighIns(user.id, 2).then((rows) => {
      // Most recent weigh-in that isn't the currently edited date.
      const prior = [...rows].reverse().find((r) => r.log_date !== date) ?? null;
      setPrevious(prior);
    }).catch(() => setPrevious(null));
  }, [user, date]);

  useEffect(() => {
    // Stored as lb / inches; shown in the user's own units. A typed value stays,
    // including when the date changes after typing it.
    const weightLb = log?.weekly_weight_lb ?? null;
    const waistIn = log?.weekly_waist_inches ?? null;
    if (!isEdited('weight')) {
      setWeight(toStr(weightLb === null ? null : weightFromLb(weightLb, units)));
    }
    if (!isEdited('waist')) {
      setWaist(toStr(waistIn === null ? null : waistFromInches(waistIn, units)));
    }
  }, [log, units, isEdited]);

  const weightValue = toNum(weight);
  const delta =
    weightValue !== null && previous?.weekly_weight_lb != null
      ? round1(weightValue - weightFromLb(previous.weekly_weight_lb, units))
      : null;
  const wUnit = weightUnitLabel(units);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validationError = isEdited('weight') ? validateBodyMetric('weight', weight, units) : null;
    if (validationError) {
      setWeightError(validationError);
      return;
    }
    setWeightError(null);
    const patch: Partial<DailyLog> = {};
    if (isEdited('weight')) {
      patch.weekly_weight_lb = weightValue === null ? null : weightToLb(weightValue, units);
    }
    if (isEdited('waist')) {
      patch.weekly_waist_inches = toNum(waist) === null ? null : waistToInches(Number(waist), units);
    }
    if (Object.keys(patch).length === 0) {
      // Leaving the page would look like a save, so only do it when the day is loaded.
      if (log) navigate('/');
      else setNothingToSave(true);
      return;
    }
    const saved = await save(patch);
    if (saved) navigate('/');
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <PageHeader title="Weekly Weigh-in" subtitle="Same scale, same time, before breakfast" backTo="/log" />

      {!isSunday && (
        <div className="card mb-4 flex items-start gap-3 border-l-4 border-l-amber-500">
          <CalendarDays className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" aria-hidden />
          <p className="text-sm text-slate-700 dark:text-slate-200">
            Weigh-ins are planned for <strong>Sunday mornings</strong>. You can still record one
            today, but weekly trends compare Sunday to Sunday.
          </p>
        </div>
      )}

      <div className="mb-4">
        <label htmlFor="date" className="label">
          Date
        </label>
        <input
          id="date"
          type="date"
          value={date}
          max={today}
          onChange={(e) => setDate(e.target.value)}
          className="field"
        />
      </div>

      <div className="card mb-4 space-y-4">
        <div>
          <label htmlFor="weight" className="label">
            Weight ({wUnit})
          </label>
          <input
            id="weight"
            type="number"
            inputMode="decimal"
            min={0}
            step="0.1"
            value={weight}
            onChange={(e) => {
              setWeight(e.target.value);
              markEdited('weight');
              if (weightError) setWeightError(null);
            }}
            placeholder={units === 'us' ? 'e.g. 212.4' : 'e.g. 96.3'}
            className={weightError ? 'field border-red-500 dark:border-red-500' : 'field'}
          />
          {weightError && (
            <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
              {weightError}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="waist" className="label">
            Waist ({waistUnitLabel(units)})
          </label>
          <input
            id="waist"
            type="number"
            inputMode="decimal"
            min={0}
            step="0.1"
            value={waist}
            onChange={(e) => {
              setWaist(e.target.value);
              markEdited('waist');
            }}
            placeholder={units === 'us' ? 'e.g. 36.5' : 'e.g. 92.7'}
            className="field"
          />
        </div>
      </div>

      {(previous?.weekly_weight_lb != null || profile?.goal_weight_lb != null) && (
        <div className="card mb-4 flex items-center gap-3">
          <Scale className="h-5 w-5 shrink-0 text-emerald-500" aria-hidden />
          <div className="text-sm text-slate-600 dark:text-slate-300">
            {previous?.weekly_weight_lb != null && (
              <p>
                Last weigh-in:{' '}
                <strong>
                  {weightFromLb(previous.weekly_weight_lb, units)} {wUnit}
                </strong>
                {delta !== null && (
                  <span className={delta <= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                    {' '}
                    ({delta > 0 ? '+' : ''}
                    {delta} {wUnit})
                  </span>
                )}
              </p>
            )}
            {profile?.goal_weight_lb != null && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Goal: {weightFromLb(profile.goal_weight_lb, units)} {wUnit}
              </p>
            )}
          </div>
        </div>
      )}

      <DailyFormNotice
        error={error}
        loadError={loadError}
        nothingToSave={nothingToSave}
        onRetry={() => void reload()}
      />

      <button type="submit" disabled={saving || loading} className="btn-primary">
        {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        Save weigh-in
      </button>
    </form>
  );
}

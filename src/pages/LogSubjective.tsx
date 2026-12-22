import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { Loader2 } from 'lucide-react';
import { useDailyLog } from '~/hooks/useDailyLog';
import { useEditedFields } from '~/hooks/useEditedFields';
import { ENERGY_EMOJIS, HUNGER_EMOJIS, STRESS_EMOJIS } from '~/lib/constants';
import type { DailyLog } from '~/lib/types';
import { DailyFormNotice } from '~/components/DailyFormNotice';
import { PageHeader } from '~/components/PageHeader';
import { EmojiScale } from '~/components/EmojiScale';

export default function LogSubjective() {
  const navigate = useNavigate();
  const today = format(new Date(), 'yyyy-MM-dd');
  const { log, loading, saving, error, loadError, save, reload } = useDailyLog(today);
  const { markEdited, isEdited, nothingToSave, setNothingToSave } = useEditedFields<'energy' | 'stress' | 'hunger' | 'notes'>();

  const [energy, setEnergy] = useState<number | null>(null);
  const [stress, setStress] = useState<number | null>(null);
  const [hunger, setHunger] = useState<number | null>(null);
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (!log) return;
    if (!isEdited('energy')) setEnergy(log.energy_score);
    if (!isEdited('stress')) setStress(log.stress_score);
    if (!isEdited('hunger')) setHunger(log.hunger_score);
    if (!isEdited('notes')) setNotes(log.notes ?? '');
  }, [log, isEdited]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch: Partial<DailyLog> = {};
    if (isEdited('energy')) patch.energy_score = energy;
    if (isEdited('stress')) patch.stress_score = stress;
    if (isEdited('hunger')) patch.hunger_score = hunger;
    if (isEdited('notes')) patch.notes = notes.trim() || null;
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
    <form onSubmit={handleSubmit}>
      <PageHeader
        title="How are you feeling?"
        subtitle={format(new Date(), 'EEEE, MMMM d')}
        backTo="/log"
      />

      <div className="card mb-4 space-y-5">
        <EmojiScale
          label="Energy"
          emojis={ENERGY_EMOJIS}
          value={energy}
          onChange={(value) => {
            setEnergy(value);
            markEdited('energy');
          }}
          captions={['Drained', 'Wired']}
        />
        <EmojiScale
          label="Stress"
          emojis={STRESS_EMOJIS}
          value={stress}
          onChange={(value) => {
            setStress(value);
            markEdited('stress');
          }}
          captions={['Calm', 'Overwhelmed']}
        />
        <EmojiScale
          label="Hunger"
          emojis={HUNGER_EMOJIS}
          value={hunger}
          onChange={(value) => {
            setHunger(value);
            markEdited('hunger');
          }}
          captions={['Satisfied', 'Ravenous']}
        />
      </div>

      <div className="mb-4">
        <label htmlFor="notes" className="label">
          Notes
        </label>
        <textarea
          id="notes"
          rows={4}
          value={notes}
          onChange={(e) => {
            setNotes(e.target.value);
            markEdited('notes');
          }}
          placeholder="Anything worth remembering about today…"
          className="field resize-none"
        />
      </div>

      <DailyFormNotice
        error={error}
        loadError={loadError}
        nothingToSave={nothingToSave}
        onRetry={() => void reload()}
      />

      <button type="submit" disabled={saving || loading} className="btn-primary">
        {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        Save check-in
      </button>
    </form>
  );
}

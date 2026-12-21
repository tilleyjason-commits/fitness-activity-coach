import { useEffect, useRef, useState, type FocusEvent } from 'react';
import { ConfirmInline, useInlineConfirm } from '~/components/ConfirmInline';
import { AlertTriangle, Camera, Clock, CloudOff, ImagePlus, Loader2, Pencil, Plus, RefreshCw, Sparkles, Star, Trash2, X } from 'lucide-react';
import { MEAL_SLOT_ICONS, MEAL_SLOT_LABELS, MEAL_SLOT_TIMES } from '~/lib/constants';
import { toHHMM } from '~/lib/evaluate';
import { friendlyErrorMessage, looksTechnicalError } from '~/lib/user-errors';
import type { FavoriteFood, MealFavorite } from '~/lib/meal-favorites';
import type { MacrosFromAI, MealFood, MealLog, MealSlot } from '~/lib/types';

export type MealSlotTimeMeta = { start: string; hint: string };

type CardState = 'idle' | 'calculating' | 'results' | 'saved' | 'error';

type Confidence = 'high' | 'medium' | 'low' | null;
const MACRO_FIELDS = ['calories', 'protein_g', 'carbs_g', 'fat_g'] as const;
type PhotoPortion = Pick<MacrosFromAI['foods'][number], (typeof MACRO_FIELDS)[number] | 'quantity' | 'unit'>;

/** Editable food row — numeric fields kept as strings while typing. */
interface FoodDraft {
  food_name: string;
  quantity: string;
  unit: string;
  calories: string;
  protein_g: string;
  carbs_g: string;
  fat_g: string;
  confidence: Confidence;
  photoPortion?: PhotoPortion;
}

export interface MealSaveInput {
  rawInput: string;
  mealTime: string | null;
  foods: {
    food_name: string;
    quantity: number | null;
    unit: string | null;
    calories: number;
    protein_g: number;
    carbs_g: number;
    fat_g: number;
    confidence: Confidence;
  }[];
}

/** A prior meal (favorited or recently logged) offered as a one-tap re-log. */
export interface QuickAddOption {
  label: string;
  mealTime: string | null;
  foods: FavoriteFood[];
}

interface MealCardProps {
  slot: MealSlot;
  /** Saved row for this slot, if any. */
  mealLog: MealLog | null;
  /** Saved food rows belonging to mealLog. */
  foods: MealFood[];
  /** Profile-resolved slot times; defaults to the Jason baseline schedule. */
  slotTimes?: Record<MealSlot, MealSlotTimeMeta>;
  onCalculate: (description: string, slot: MealSlot) => Promise<MacrosFromAI>;
  onCalculatePhoto?: (photo: File, slot: MealSlot, signal: AbortSignal) => Promise<MacrosFromAI>;
  onSave: (slot: MealSlot, input: MealSaveInput) => Promise<void>;
  onClear: (slot: MealSlot) => Promise<void>;
  /** Favorited meals for this slot, newest first — one-tap re-log without AI. */
  favorites?: MealFavorite[];
  /** Recently logged meals for this slot (deduped), most recent first. */
  recents?: QuickAddOption[];
  /** True when the currently saved meal is already in favorites. */
  isFavorited?: boolean;
  onToggleFavorite?: () => void;
  /**
   * False while the day's meals are loading or after a failed read. A missing
   * `mealLog` then means "unknown", not "deleted", so an open edit is kept.
   */
  serverStateKnown?: boolean;
  /**
   * Present when this slot's latest edit is saved on-device awaiting sync.
   * `rejected` means the server refused it: show Retry and Discard, never
   * "will sync" copy.
   */
  pendingSync?: {
    message: string;
    onRetry?: () => void;
    onDiscard?: () => void;
    rejected?: boolean;
  } | null;
}

function toDraft(food: MealFood): FoodDraft {
  return {
    food_name: food.food_name,
    quantity: food.quantity === null ? '' : String(food.quantity),
    unit: food.unit ?? '',
    calories: String(food.calories),
    protein_g: String(food.protein_g),
    carbs_g: String(food.carbs_g),
    fat_g: String(food.fat_g),
    confidence: food.confidence,
  };
}

function aiToDraft(food: MacrosFromAI['foods'][number], fromPhoto = false): FoodDraft {
  return {
    food_name: food.food_name,
    quantity: String(food.quantity),
    unit: food.unit,
    calories: String(food.calories),
    protein_g: String(food.protein_g),
    carbs_g: String(food.carbs_g),
    fat_g: String(food.fat_g),
    confidence: food.confidence,
    photoPortion: fromPhoto ? food : undefined,
  };
}

function applyDraftEdit(draft: FoodDraft, patch: Partial<FoodDraft>): FoodDraft {
  const next = { ...draft, ...patch };
  const portion = draft.photoPortion;
  if (!portion || next.unit.trim().toLowerCase() !== portion.unit.trim().toLowerCase()) return next;
  if (!next.quantity.trim()) return next;
  const ratio = Number(next.quantity) / portion.quantity;
  if (!Number.isFinite(ratio) || ratio <= 0) return next;

  if (patch.quantity !== undefined) {
    for (const field of MACRO_FIELDS) {
      const precision = field === 'calories' ? 1 : 10;
      const scaled = Math.round(portion[field] * ratio * precision) / precision;
      if (Number.isFinite(scaled)) next[field] = String(scaled);
    }
  } else if (MACRO_FIELDS.some((field) => patch[field] !== undefined)) {
    // A manual macro correction becomes the reference for that field only.
    const updated = { ...portion };
    for (const field of MACRO_FIELDS) {
      const value = Number(patch[field]);
      if (Number.isFinite(value / ratio) && value >= 0) updated[field] = value / ratio;
    }
    next.photoPortion = updated;
  }
  return next;
}

function num(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Blank row for manual entry — the fallback when AI is unavailable. */
function emptyDraft(): FoodDraft {
  return {
    food_name: '',
    quantity: '',
    unit: '',
    calories: '',
    protein_g: '',
    carbs_g: '',
    fat_g: '',
    confidence: null,
  };
}

function draftTotals(drafts: FoodDraft[]) {
  return drafts.reduce(
    (acc, d) => ({
      calories: acc.calories + num(d.calories),
      protein: acc.protein + num(d.protein_g),
      carbs: acc.carbs + num(d.carbs_g),
      fat: acc.fat + num(d.fat_g),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );
}

const CONFIDENCE_DOT: Record<'high' | 'medium' | 'low', string> = {
  high: 'bg-emerald-500',
  medium: 'bg-amber-500',
  low: 'bg-red-500',
};

interface QuickAddChip extends QuickAddOption {
  kind: 'favorite' | 'recent';
}

/** One-tap re-log row: favorited meals (starred) and recent meals (clock). */
function QuickAddChips({
  chips,
  disabled,
  slotLabel,
  onSelect,
}: {
  chips: QuickAddChip[];
  disabled: boolean;
  slotLabel: string;
  onSelect: (chip: QuickAddChip) => void;
}) {
  if (chips.length === 0) return null;
  const hasFavorite = chips.some((chip) => chip.kind === 'favorite');
  return (
    <div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Quick add ${slotLabel}`}>
        {chips.map((chip) => (
          <button
            key={`${chip.kind}-${chip.label}`}
            type="button"
            onClick={() => onSelect(chip)}
            disabled={disabled}
            className="flex min-h-11 items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 transition-colors hover:border-emerald-400 hover:text-emerald-600 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-emerald-500/60 dark:hover:text-emerald-400"
          >
            {chip.kind === 'favorite' ? (
              <Star className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-500" aria-hidden />
            ) : (
              <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            )}
            {chip.label}
          </button>
        ))}
      </div>
      {hasFavorite && (
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          Favorites are saved on this device only.
        </p>
      )}
    </div>
  );
}

/** One meal slot: describe → AI calculate → edit → save into meal_logs. */
export function MealCard({
  slot,
  mealLog: currentMealLog,
  foods,
  slotTimes = MEAL_SLOT_TIMES,
  onCalculate,
  onCalculatePhoto,
  onSave,
  onClear,
  favorites = [],
  recents = [],
  isFavorited = false,
  onToggleFavorite,
  serverStateKnown = true,
  pendingSync = null,
}: MealCardProps) {
  const slotMeta = slotTimes[slot] ?? MEAL_SLOT_TIMES[slot];
  const [state, setState] = useState<CardState>(currentMealLog ? 'saved' : 'idle');
  // The meal an open edit belongs to. When a background read fails, the page
  // drops its rows; hold on to this one until the server state is known again,
  // or the edit would be thrown away. Never holds a meal that is only being
  // viewed, and a successful clear lets go of it at once.
  const heldMealLog = useRef<MealLog | null>(currentMealLog);
  if (currentMealLog) heldMealLog.current = currentMealLog;
  else if (serverStateKnown) heldMealLog.current = null;
  const isEditing = state !== 'saved' && state !== 'idle';
  const mealLog = currentMealLog ?? (isEditing ? heldMealLog.current : null);
  const [description, setDescription] = useState(mealLog?.raw_input ?? '');
  const [mealTime, setMealTime] = useState(
    toHHMM(mealLog?.meal_time ?? null) ?? slotMeta.start,
  );
  const [drafts, setDrafts] = useState<FoodDraft[]>([]);
  const [saving, setSaving] = useState(false);
  const clearConfirm = useInlineConfirm();
  const dismissClearConfirm = clearConfirm.dismiss;
  /** Clear failures keep the card's current view; shown beside its actions. */
  const [clearError, setClearError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  /** After a clear, focus the slot's add button once the card collapses. */
  const focusAddAfterCollapse = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoEstimates, setPhotoEstimates] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const photoRequest = useRef<AbortController | null>(null);
  /** Visible notice when the backup model served — never silent. */
  const [providerNotice, setProviderNotice] = useState<{
    model: string;
    reason: string | null;
  } | null>(null);
  // Empty slots collapse to a one-line row so seven cards fit one screen.
  const [expanded, setExpanded] = useState(mealLog !== null);

  // Re-sync only when the underlying row appears/disappears, so in-progress
  // edits on other cards survive parent reloads.
  useEffect(() => {
    setPhoto(null);
    setPhotoError(null);
    setPhotoEstimates(false);
    setPhotoBusy(false);
    dismissClearConfirm();
    setClearError(null);
    if (mealLog) {
      setDescription(mealLog.raw_input ?? '');
      setMealTime(toHHMM(mealLog.meal_time) ?? slotMeta.start);
      setState('saved');
      setExpanded(true);
    } else {
      setDescription('');
      setMealTime(slotMeta.start);
      setDrafts([]);
      setState('idle');
      setExpanded(false);
    }
    setError(null);
    setProviderNotice(null);
    return () => {
      photoRequest.current?.abort();
      photoRequest.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mealLog?.id, slotMeta.start]);

  function discardPhoto() {
    setPhoto(null);
    setPhotoError(null);
  }

  async function handleCalculatePhoto() {
    if (!photo || !onCalculatePhoto || busy || photoRequest.current) return;
    const controller = new AbortController();
    photoRequest.current = controller;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const result = await onCalculatePhoto(photo, slot, controller.signal);
      if (controller.signal.aborted) return;
      discardPhoto();
      setDescription('');
      setProviderNotice(null);
      setPhotoEstimates(true);
      setDrafts(result.foods.map((food) => aiToDraft(food, true)));
      setState('results');
    } catch (e) {
      if (!controller.signal.aborted) {
        setPhotoError(e instanceof Error ? e.message : 'Photo analysis failed. Try again or add food manually.');
      }
    } finally {
      if (photoRequest.current === controller) {
        photoRequest.current = null;
        setPhotoBusy(false);
      }
    }
  }

  async function handleCalculate() {
    const trimmed = description.trim();
    if (!trimmed) return;
    discardPhoto();
    setState('calculating');
    setError(null);
    setProviderNotice(null);
    try {
      const result = await onCalculate(trimmed, slot);
      setPhotoEstimates(false);
      setDrafts(result.foods.map((food) => aiToDraft(food)));
      if (result.fallback) {
        setProviderNotice({
          model: result.model ?? 'the backup model',
          reason: result.fallback_reason ?? null,
        });
      } else {
        setProviderNotice(null);
      }
      setState('results');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Macro calculation failed');
      setState('error');
    }
  }

  async function handleSave() {
    discardPhoto();
    setSaving(true);
    setError(null);
    try {
      await onSave(slot, {
        rawInput: description.trim(),
        mealTime: mealTime || null,
        foods: drafts.map((d) => ({
          food_name: d.food_name.trim() || 'Unknown food',
          quantity: d.quantity.trim() === '' ? null : num(d.quantity),
          unit: d.unit.trim() || null,
          calories: Math.round(num(d.calories)),
          protein_g: num(d.protein_g),
          carbs_g: num(d.carbs_g),
          fat_g: num(d.fat_g),
          confidence: d.confidence,
        })),
      });
      setState('saved');
    } catch (e) {
      setError(
        looksTechnicalError(e)
          ? friendlyErrorMessage(e, 'save')
          : e instanceof Error
            ? e.message
            : 'Couldn’t save this meal. Please try again.',
      );
      setState('error');
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    discardPhoto();
    setError(null);
    setClearError(null);
    if (!mealLog) {
      setPhotoEstimates(false);
      clearConfirm.dismiss();
      setDescription('');
      setDrafts([]);
      setState('idle');
      setExpanded(false);
      focusAddAfterCollapse.current = true;
      return;
    }
    setSaving(true);
    try {
      await onClear(slot);
      heldMealLog.current = null;
      // Parent reload drops mealLog → the sync effect resets this card to idle
      // and collapses it; focus then moves to the slot's add button.
      focusAddAfterCollapse.current = true;
      (addButtonRef.current ?? headingRef.current)?.focus();
      clearConfirm.dismiss();
    } catch (e) {
      // Keep the saved meal (or the edit drafts) on screen; only report.
      setClearError(
        looksTechnicalError(e)
          ? friendlyErrorMessage(e, 'clear')
          : e instanceof Error
            ? e.message
            : 'Couldn’t clear this meal. Please try again.',
      );
      clearConfirm.cancel();
    } finally {
      setSaving(false);
    }
  }

  function requestClear() {
    setClearError(null);
    if (!mealLog) {
      void handleClear();
      return;
    }
    clearConfirm.show();
  }

  /** One-tap re-log a favorited or recent meal — skips AI and manual entry entirely. */
  async function handleQuickLog(option: QuickAddOption) {
    discardPhoto();
    setSaving(true);
    setError(null);
    try {
      await onSave(slot, {
        rawInput: option.label,
        mealTime: option.mealTime ?? mealTime,
        foods: option.foods,
      });
      setState('saved');
      setExpanded(true);
    } catch (e) {
      setError(
        looksTechnicalError(e)
          ? friendlyErrorMessage(e, 'save')
          : e instanceof Error
            ? e.message
            : 'Couldn’t save this meal. Please try again.',
      );
      setState('error');
    } finally {
      setSaving(false);
    }
  }

  function startEdit() {
    clearConfirm.dismiss();
    setClearError(null);
    setDrafts(foods.map(toDraft));
    setState('results');
  }

  /** Manual entry stays available when AI fails (or is never used). */
  function addManualFood() {
    discardPhoto();
    setError(null);
    setDrafts((prev) => [...prev, emptyDraft()]);
    setState('results');
  }

  function updateDraft(index: number, patch: Partial<FoodDraft>) {
    setDrafts((prev) => prev.map((d, i) => (i === index ? applyDraftEdit(d, patch) : d)));
  }

  function removeDraft(index: number) {
    setDrafts((prev) => prev.filter((_, i) => i !== index));
  }

  const totals = draftTotals(drafts);
  const busy = state === 'calculating' || photoBusy || saving;
  // While a clear is being confirmed, nothing else in the card can run.
  const locked = busy || (clearConfirm.open && !!mealLog);
  const SlotIcon = MEAL_SLOT_ICONS[slot];
  const collapsed = state === 'idle' && !mealLog && !expanded;

  useEffect(() => {
    if (!collapsed || !focusAddAfterCollapse.current) return;
    focusAddAfterCollapse.current = false;
    // Only take focus back if it is still where the clear left it (on this
    // card, or dropped to <body> when the focused heading unmounted).
    const active = document.activeElement;
    const focusIsOurs =
      !active || active === document.body || Boolean(addButtonRef.current?.closest('section')?.contains(active));
    if (focusIsOurs) addButtonRef.current?.focus();
  }, [collapsed]);

  /**
   * Focus left this card for another element after a clear that has not
   * collapsed it yet: a later collapse must not pull focus back.
   */
  function handleCardBlur(event: FocusEvent<HTMLElement>) {
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) {
      focusAddAfterCollapse.current = false;
    }
  }

  // Favorites first, then recents not already favorited — one-tap re-log,
  // capped so the row never crowds out the rest of the slot.
  const quickAddChips: QuickAddChip[] = [
    ...favorites.map((f) => ({ label: f.label, mealTime: f.mealTime, foods: f.foods, kind: 'favorite' as const })),
    ...recents
      .filter((r) => !favorites.some((f) => f.label === r.label))
      .map((r) => ({ ...r, kind: 'recent' as const })),
  ].slice(0, 4);

  // Empty + untouched: a one-line row keeps seven slots on one screen.
  if (collapsed) {
    return (
      <section className="card mb-2 py-2" aria-label={MEAL_SLOT_LABELS[slot]}>
        <button
          ref={addButtonRef}
          type="button"
          onClick={() => setExpanded(true)}
          className="flex min-h-11 w-full items-center gap-2.5 text-left"
        >
          <SlotIcon className="h-5 w-5 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">
              <span className="sr-only">Add </span>
              {MEAL_SLOT_LABELS[slot]}
            </span>
            <span className="block text-xs text-slate-500 dark:text-slate-400">
              {slotMeta.hint}
            </span>
          </span>
          <Plus className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
        </button>
        {quickAddChips.length > 0 && (
          <div className="mt-1.5 pl-0.5">
            <QuickAddChips
              chips={quickAddChips}
              disabled={busy}
              slotLabel={MEAL_SLOT_LABELS[slot]}
              onSelect={(chip) => void handleQuickLog(chip)}
            />
          </div>
        )}
      </section>
    );
  }

  const clearConfirmPanel = clearConfirm.open && mealLog ? (
    <ConfirmInline
      title={`Clear ${MEAL_SLOT_LABELS[slot]}?`}
      description="This removes this meal and its foods from the day's log."
      confirmLabel={
        <>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
          Clear meal
        </>
      }
      onConfirm={() => void handleClear()}
      onCancel={clearConfirm.cancel}
      busy={busy}
    />
  ) : null;

  const clearErrorAlert = clearError ? (
    <p role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">
      {clearError}
    </p>
  ) : null;

  return (
    <section className="card mb-4 min-w-0" aria-label={MEAL_SLOT_LABELS[slot]} onBlur={handleCardBlur}>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <SlotIcon className="h-5 w-5 shrink-0 text-emerald-500" aria-hidden />
                <div className="min-w-0">
                  <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold focus:outline-none">
                    {MEAL_SLOT_LABELS[slot]}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {slotMeta.hint}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {state === 'saved' && onToggleFavorite && (
                  <button
                    type="button"
                    onClick={onToggleFavorite}
                    aria-pressed={isFavorited}
                    aria-label={isFavorited ? 'Remove from favorites' : 'Save as favorite'}
                    className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-500 transition-colors dark:text-slate-400 hover:bg-slate-100 hover:text-amber-500 dark:hover:bg-slate-700/60"
                  >
                    <Star
                      className={`h-4 w-4 ${isFavorited ? 'fill-amber-500 text-amber-500' : ''}`}
                      aria-hidden
                    />
                  </button>
                )}
                <input
                  type="time"
                  value={mealTime}
                  onChange={(e) => setMealTime(e.target.value)}
                  disabled={locked || state === 'saved'}
                  aria-label={`${MEAL_SLOT_LABELS[slot]} time`}
                  className="field w-auto px-2 py-1.5 text-sm"
                />
              </div>
            </header>

            {providerNotice && (
              <div
                role="status"
                className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
              >
                <p className="font-medium">
                  Backup AI estimated these macros — double-check the numbers.
                </p>
                <details className="mt-1">
                  <summary className="cursor-pointer font-semibold">Details</summary>
                  <p className="mt-1">
                    Served by {providerNotice.model}
                    {providerNotice.reason && ` — ${providerNotice.reason}`}. The primary provider
                    was unavailable, so the backup answered instead.
                  </p>
                </details>
              </div>
            )}

      {state === 'saved' && mealLog ? (
        <>
          {mealLog.raw_input && (
            <p className="mb-2 text-xs italic text-slate-500 dark:text-slate-400">
              “{mealLog.raw_input}”
            </p>
          )}
          <ul className="mb-2 divide-y divide-slate-100 dark:divide-slate-700/60">
            {foods.map((food) => (
              <li key={food.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                <span className="flex items-center gap-2 truncate">
                  {food.confidence && (
                    <span
                      role="img"
                      aria-label={`${food.confidence} confidence`}
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${CONFIDENCE_DOT[food.confidence]}`}
                    />
                  )}
                  <span className="truncate">
                    {food.quantity !== null && `${food.quantity} `}
                    {food.unit && `${food.unit} `}
                    {food.food_name}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                  {food.calories} cal
                </span>
              </li>
            ))}
          </ul>
          <p className="mb-3 text-right text-sm font-semibold tabular-nums">
            {mealLog.total_calories} cal · P {mealLog.total_protein_g}g · C {mealLog.total_carbs_g}g
            · F {mealLog.total_fat_g}g
          </p>
          {onToggleFavorite && isFavorited && (
            <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">
              Favorite — saved on this device only.
            </p>
          )}
          {pendingSync?.rejected ? (
            <div
              role="alert"
              className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2 dark:border-red-500/40 dark:bg-red-900/20"
            >
              <span className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {pendingSync.message}
              </span>
              <span className="flex shrink-0 gap-1.5">
                {pendingSync.onRetry && (
                  <button
                    type="button"
                    onClick={pendingSync.onRetry}
                    className="flex items-center gap-1 rounded-lg bg-red-100 px-2.5 py-1 text-xs font-semibold text-red-700 transition-colors hover:bg-red-200 dark:bg-red-900/40 dark:text-red-300 dark:hover:bg-red-900/60"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden />
                    Retry
                  </button>
                )}
                {pendingSync.onDiscard && (
                  <button
                    type="button"
                    onClick={pendingSync.onDiscard}
                    className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 dark:text-red-300 dark:hover:bg-red-900/40"
                  >
                    <X className="h-3 w-3" aria-hidden />
                    Discard
                  </button>
                )}
              </span>
            </div>
          ) : pendingSync && (
            <div
              role="status"
              className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
            >
              <span className="flex items-center gap-1.5">
                <CloudOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {pendingSync.message}
              </span>
              {pendingSync.onRetry && (
                <button
                  type="button"
                  onClick={pendingSync.onRetry}
                  className="flex shrink-0 items-center gap-1 rounded-lg bg-amber-200/70 px-2.5 py-1 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-200 dark:bg-amber-500/20 dark:text-amber-100 dark:hover:bg-amber-500/30"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden />
                  Sync now
                </button>
              )}
            </div>
          )}
          {clearErrorAlert}
          {clearConfirmPanel ?? (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={startEdit}
                disabled={busy}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-200 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-300 disabled:opacity-50 dark:bg-slate-700 dark:text-slate-200 dark:hover:bg-slate-600"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
              </button>
              <button
                ref={clearConfirm.triggerRef}
                type="button"
                onClick={requestClear}
                disabled={busy}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-red-50 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-100 disabled:opacity-50 dark:bg-red-900/30 dark:text-red-400 dark:hover:bg-red-900/50"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                )}
                Clear
              </button>
            </div>
          )}
        </>
      ) : state === 'error' ? (
        <>
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {error ?? 'Something went wrong.'}
          </p>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => setState(drafts.length > 0 ? 'results' : 'idle')}
              className="w-full rounded-xl bg-slate-200 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-200 dark:hover:bg-slate-600"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={addManualFood}
              className="w-full rounded-xl border border-slate-300 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              Add food manually
            </button>
          </div>
        </>
      ) : (
        <>
          {state === 'idle' && quickAddChips.length > 0 && (
            <div className="mb-3">
              <QuickAddChips
                chips={quickAddChips}
                disabled={locked}
                slotLabel={MEAL_SLOT_LABELS[slot]}
                onSelect={(chip) => void handleQuickLog(chip)}
              />
            </div>
          )}
          {onCalculatePhoto && (
            <div className="mb-3 rounded-xl border border-slate-200 p-2.5 dark:border-slate-700">
              <div className="flex flex-wrap gap-2">
                {([
                  { label: 'Take photo', capture: 'environment', Icon: Camera },
                  { label: 'Choose photo', capture: undefined, Icon: ImagePlus },
                ] as const).map(({ label, capture, Icon }) => (
                  <label key={label} className="relative flex-1">
                    <input
                      type="file"
                      accept="image/*"
                      capture={capture}
                      disabled={locked}
                      className="peer sr-only"
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        e.currentTarget.value = '';
                        if (file) {
                          setPhoto(file);
                          setPhotoError(null);
                        }
                      }}
                    />
                    <span className="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-300 px-2 text-sm font-medium peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-500 peer-disabled:cursor-not-allowed peer-disabled:opacity-50 dark:border-slate-600">
                      <Icon className="h-4 w-4 shrink-0" aria-hidden />
                      {label}
                    </span>
                  </label>
                ))}
              </div>
              {photo && (
                <div className="mt-2 space-y-2">
                  <p className="truncate text-sm">{photo.name}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Analysis sends the photo to OpenRouter. The photo is not saved with your meal.
                    {drafts.length > 0 && ' A new estimate replaces the food rows below.'}
                  </p>
                  {photoError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{photoError}</p>}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => void handleCalculatePhoto()}
                      className="min-h-11 rounded-lg bg-emerald-700 px-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                    >
                      {photoBusy ? 'Analyzing photo…' : photoError ? 'Retry photo analysis' : 'Analyze photo'}
                    </button>
                    <button type="button" onClick={discardPhoto} disabled={locked}
                      className="min-h-11 rounded-lg px-2 text-sm font-medium disabled:opacity-50">
                      Remove photo
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            disabled={locked}
            rows={2}
            placeholder="Describe what you ate..."
            aria-label={`${MEAL_SLOT_LABELS[slot]} description`}
            className="field mb-3 resize-none"
          />

          {(state === 'results' || drafts.length > 0) && (
            <fieldset disabled={locked} aria-label="Meal foods" className="mb-3 min-w-0 space-y-2">
              {photoEstimates && (
                <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
                  Photo estimates aren’t exact. Changing a quantity scales that food’s macros if the unit stays the same.
                </p>
              )}
              {drafts.map((draft, i) => (
                <div
                  key={i}
                  className="rounded-xl border border-slate-200 p-2.5 dark:border-slate-700/60"
                >
                  <div className="mb-2 flex items-center gap-2">
                    {draft.confidence && (
                      <span
                        role="img"
                        aria-label={`${draft.confidence} confidence`}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${CONFIDENCE_DOT[draft.confidence]}`}
                      />
                    )}
                    <input
                      type="text"
                      value={draft.food_name}
                      onChange={(e) => updateDraft(i, { food_name: e.target.value })}
                      aria-label="Food name"
                      className="field flex-1 px-2 py-1.5 text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => removeDraft(i)}
                      aria-label={draft.food_name.trim() ? `Remove ${draft.food_name.trim()}` : `Remove food ${i + 1}`}
                      className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors dark:text-slate-400 hover:bg-slate-100 hover:text-red-500 dark:hover:bg-slate-700"
                    >
                      <X className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                  {photoEstimates && draft.confidence === 'low' && (
                    <p className="mb-2 text-xs font-medium text-amber-800 dark:text-amber-300">
                      Uncertain estimate — check this food and portion.
                    </p>
                  )}
                  <div className="grid grid-cols-6 gap-1.5">
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">Qty</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={draft.quantity}
                        onChange={(e) => updateDraft(i, { quantity: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">Unit</span>
                      <input
                        type="text"
                        value={draft.unit}
                        onChange={(e) => updateDraft(i, { unit: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">Cal</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        value={draft.calories}
                        onChange={(e) => updateDraft(i, { calories: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">P (g)</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={draft.protein_g}
                        onChange={(e) => updateDraft(i, { protein_g: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">C (g)</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={draft.carbs_g}
                        onChange={(e) => updateDraft(i, { carbs_g: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                    <label className="col-span-1 block">
                      <span className="block text-xs text-slate-500 dark:text-slate-400">F (g)</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={draft.fat_g}
                        onChange={(e) => updateDraft(i, { fat_g: e.target.value })}
                        className="field px-1.5 py-1 text-xs"
                      />
                    </label>
                  </div>
                </div>
              ))}
              <p className="text-right text-sm font-semibold tabular-nums">
                Total: {Math.round(totals.calories)} cal · P {Math.round(totals.protein * 10) / 10}g
                · C {Math.round(totals.carbs * 10) / 10}g · F {Math.round(totals.fat * 10) / 10}g
              </p>
            </fieldset>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void handleCalculate()}
              disabled={locked || description.trim() === ''}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-700 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {state === 'calculating' ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <Sparkles className="h-4 w-4" aria-hidden />
              )}
              {state === 'calculating' ? 'Calculating…' : 'Calculate with AI'}
            </button>
            {state === 'results' && (
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={locked || drafts.length === 0}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-800 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-700 disabled:opacity-50 dark:bg-slate-200 dark:text-slate-900 dark:hover:bg-white"
              >
                {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                Save
              </button>
            )}
            {(state === 'results' || mealLog) && (
              <button
                ref={clearConfirm.triggerRef}
                type="button"
                onClick={requestClear}
                disabled={locked}
                aria-label={`Clear ${MEAL_SLOT_LABELS[slot]}`}
                className="flex min-h-11 min-w-11 items-center justify-center rounded-xl bg-slate-200 px-3 text-slate-600 transition-colors hover:bg-slate-300 disabled:opacity-50 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
              >
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>

          {clearErrorAlert && <div className="mt-2">{clearErrorAlert}</div>}
          {clearConfirmPanel && <div className="mt-2">{clearConfirmPanel}</div>}

          <button
            type="button"
            onClick={addManualFood}
            disabled={locked}
            className="mt-2 w-full rounded-xl border border-dashed border-slate-300 py-2 text-sm font-medium text-slate-500 transition-colors hover:border-slate-400 hover:text-slate-700 disabled:opacity-50 dark:border-slate-600 dark:text-slate-400 dark:hover:border-slate-500 dark:hover:text-slate-200"
          >
            + Add food manually
          </button>
        </>
      )}
    </section>
  );
}

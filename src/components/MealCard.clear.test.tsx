import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MealCard } from '~/components/MealCard';
import type { MealFood, MealLog } from '~/lib/types';

const onCalculate = vi.fn();
const onSave = vi.fn();
const onClear = vi.fn();

function savedLunch(): MealLog {
  return {
    id: 'm-lunch',
    daily_log_id: 'dl-1',
    meal_slot: 'lunch',
    meal_time: '12:30',
    raw_input: 'chicken and rice',
    total_calories: 550,
    total_protein_g: 45,
    total_carbs_g: 60,
    total_fat_g: 12,
    created_at: '2026-01-01T00:00:00Z',
  } as MealLog;
}

function savedFoods(): MealFood[] {
  return [
    {
      id: 'f-1',
      meal_log_id: 'm-lunch',
      food_name: 'Chicken breast',
      quantity: 6,
      unit: 'oz',
      calories: 280,
      protein_g: 42,
      carbs_g: 0,
      fat_g: 6,
      confidence: 'high',
      created_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'f-2',
      meal_log_id: 'm-lunch',
      food_name: 'Rice',
      quantity: 1,
      unit: 'cup',
      calories: 270,
      protein_g: 3,
      carbs_g: 60,
      fat_g: 6,
      confidence: 'medium',
      created_at: '2026-01-01T00:00:00Z',
    },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('MealCard clear confirmation', () => {
  it('asks for confirmation before clearing a saved meal and keeps it on Cancel', async () => {
    const user = userEvent.setup();
    render(
      <MealCard
        slot="lunch"
        mealLog={savedLunch()}
        foods={savedFoods()}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    expect(onClear).not.toHaveBeenCalled();

    const dialog = screen.getByRole('alertdialog', { name: /clear lunch\?/i });
    expect(dialog).toHaveAccessibleDescription(/removes this meal/i);

    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(onClear).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByText(/Chicken breast/)).toBeInTheDocument();
  });

  it('calls onClear only after confirming Clear meal', async () => {
    const user = userEvent.setup();
    onClear.mockResolvedValue(undefined);
    render(
      <MealCard
        slot="lunch"
        mealLog={savedLunch()}
        foods={savedFoods()}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    const dialog = screen.getByRole('alertdialog', { name: /clear lunch\?/i });
    await user.click(within(dialog).getByRole('button', { name: /^clear meal$/i }));

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onClear).toHaveBeenCalledWith('lunch');
  });

  it('also requires confirmation when clearing a saved meal from edit mode', async () => {
    const user = userEvent.setup();
    onClear.mockResolvedValue(undefined);
    render(
      <MealCard
        slot="lunch"
        mealLog={savedLunch()}
        foods={savedFoods()}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^edit$/i }));
    await user.click(screen.getByRole('button', { name: 'Clear Lunch' }));
    expect(onClear).not.toHaveBeenCalled();

    const dialog = screen.getByRole('alertdialog', { name: /clear lunch\?/i });
    await user.click(within(dialog).getByRole('button', { name: /^clear meal$/i }));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onClear).toHaveBeenCalledWith('lunch');
  });

  it('discards an unsaved draft immediately without confirmation', async () => {
    const user = userEvent.setup();
    render(
      <MealCard
        slot="lunch"
        mealLog={null}
        foods={[]}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^Add Lunch/i }));
    await user.click(screen.getByRole('button', { name: /add food manually/i }));
    await user.click(screen.getByRole('button', { name: 'Clear Lunch' }));

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClear).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Add Lunch/i })).toBeInTheDocument();
  });
});

describe('MealCard clear confirmation focus', () => {
  function renderSaved(props: Partial<Parameters<typeof MealCard>[0]> = {}) {
    return render(
      <MealCard
        slot="lunch"
        mealLog={savedLunch()}
        foods={savedFoods()}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
        {...props}
      />,
    );
  }

  it('moves focus to Cancel on open, labels the dialog by its question, and returns focus to Clear on Cancel', async () => {
    const user = userEvent.setup();
    renderSaved();

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-labelledby');
    expect(dialog).toHaveAttribute('aria-describedby');
    expect(dialog).toHaveAccessibleName('Clear Lunch?');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: /^cancel$/i }));

    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^clear$/i }));
  });

  it('cancels on Escape and returns focus to Clear', async () => {
    const user = userEvent.setup();
    renderSaved();

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClear).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^clear$/i }));
  });

  it('keeps the saved meal, shows the error, and returns focus to Clear when clearing fails', async () => {
    const user = userEvent.setup();
    onClear.mockRejectedValue(new Error('Network down'));
    renderSaved();

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    await user.click(screen.getByRole('button', { name: /^clear meal$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Network down');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByText(/Chicken breast/)).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^clear$/i }));
  });

  it('moves focus to the card heading after a successful clear, then to the add button once the slot collapses', async () => {
    const user = userEvent.setup();
    onClear.mockResolvedValue(undefined);
    const { rerender } = renderSaved();

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    await user.click(screen.getByRole('button', { name: /^clear meal$/i }));

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Lunch' }));

    rerender(
      <MealCard
        slot="lunch"
        mealLog={null}
        foods={[]}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Add Lunch/i }));
  });

  it('does not pull focus to the add button on a later collapse once focus has moved on', async () => {
    const user = userEvent.setup();
    onClear.mockResolvedValue(undefined);
    const page = (mealLog: MealLog | null) => (
      <>
        <MealCard
          slot="lunch"
          mealLog={mealLog}
          foods={mealLog ? savedFoods() : []}
          onCalculate={onCalculate}
          onSave={onSave}
          onClear={onClear}
        />
        <input aria-label="Dinner description" />
      </>
    );
    const { rerender } = render(page(savedLunch()));

    await user.click(screen.getByRole('button', { name: /^clear$/i }));
    await user.click(screen.getByRole('button', { name: /^clear meal$/i }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Lunch' }));

    // The reload keeps the row (e.g. a copy still queued), so the card stays
    // expanded, and the user moves on to another slot.
    rerender(page(savedLunch()));
    const elsewhere = screen.getByLabelText('Dinner description');
    await user.click(elsewhere);
    await user.type(elsewhere, 'pasta');

    // A later reload drops the row: the collapse must not steal focus.
    rerender(page(null));
    expect(screen.getByRole('button', { name: /^Add Lunch/i })).toBeInTheDocument();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('in edit view, locks Save and the draft inputs while confirming and restores focus on Cancel, Escape, and failure', async () => {
    const user = userEvent.setup();
    onClear.mockRejectedValue(new Error('Clear failed'));
    renderSaved();

    await user.click(screen.getByRole('button', { name: /^edit$/i }));
    const trigger = screen.getByRole('button', { name: 'Clear Lunch' });

    // Open → Cancel focused, Save and drafts locked.
    await user.click(trigger);
    let dialog = screen.getByRole('alertdialog', { name: 'Clear Lunch?' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled();
    for (const input of screen.getAllByLabelText('Food name')) expect(input).toBeDisabled();
    expect(screen.getByLabelText('Lunch description')).toBeDisabled();

    // Cancel → focus back on the edit-view Clear trigger, Save re-enabled.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Lunch' }));
    expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled();
    for (const input of screen.getAllByLabelText('Food name')) expect(input).toBeEnabled();

    // Escape → same.
    await user.click(screen.getByRole('button', { name: 'Clear Lunch' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Lunch' }));

    // Failed confirm → error shown, drafts kept, focus on the trigger.
    await user.click(screen.getByRole('button', { name: 'Clear Lunch' }));
    dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: /^clear meal$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Clear failed');
    expect(screen.getAllByLabelText('Food name')).toHaveLength(2);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Lunch' }));
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe('MealCard accessibility', () => {
  it('gives confidence indicators role="img" so aria-label is valid on spans', async () => {
    const user = userEvent.setup();
    render(
      <MealCard
        slot="lunch"
        mealLog={savedLunch()}
        foods={savedFoods()}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    expect(screen.getByRole('img', { name: 'high confidence' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'medium confidence' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^edit$/i }));
    expect(screen.getByRole('img', { name: 'high confidence' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'medium confidence' })).toBeInTheDocument();
  });

  it('includes the visible slot label and hint in the collapsed add button accessible name', () => {
    render(
      <MealCard
        slot="pre_workout_snack"
        mealLog={null}
        foods={[]}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    const btn = screen.getByRole('button', { name: /Add Pre-Workout Snack/i });
    expect(btn).not.toHaveAttribute('aria-label');
    expect(btn).toHaveAccessibleName(/Pre-Workout Snack/);
    expect(btn).toHaveAccessibleName(/Fuel ~45 min/);
  });

  it('provides a fallback accessible name for unnamed meal-food remove buttons', async () => {
    const user = userEvent.setup();
    render(
      <MealCard
        slot="lunch"
        mealLog={null}
        foods={[]}
        onCalculate={onCalculate}
        onSave={onSave}
        onClear={onClear}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^Add Lunch/i }));
    await user.click(screen.getByRole('button', { name: /add food manually/i }));
    await user.click(screen.getByRole('button', { name: /add food manually/i }));

    expect(screen.getByRole('button', { name: 'Remove food 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove food 2' })).toBeInTheDocument();

    await user.type(screen.getAllByLabelText('Food name')[0], 'Apple');
    expect(screen.getByRole('button', { name: 'Remove Apple' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove food 2' })).toBeInTheDocument();
  });
});

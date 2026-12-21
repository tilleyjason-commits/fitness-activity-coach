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
    expect(dialog).toHaveTextContent(/clear this meal\?/i);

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

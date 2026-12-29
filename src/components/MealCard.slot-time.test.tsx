import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { MEAL_SLOT_TIMES } from '~/lib/constants';
import type { MealFood, MealLog } from '~/lib/types';
import { MealCard } from './MealCard';

/** A new training time moves the default time of a slot. Unsaved work must survive that. */
const times = (start: string) => ({ ...MEAL_SLOT_TIMES, lunch: { start, hint: `Lunch at ${start}` } });
const SAVED: MealLog = {
  id: 'ml-1', daily_log_id: 'dl-1', meal_slot: 'lunch', meal_time: '12:00:00', raw_input: 'rice', total_calories: 205,
  total_protein_g: 4, total_carbs_g: 45, total_fat_g: 0, created_at: '2026-12-22T12:00:00Z',
};
const RICE: MealFood = {
  id: 'mf-1', meal_log_id: 'ml-1', food_name: 'Rice', quantity: 1, unit: 'cup', calories: 205, protein_g: 4, carbs_g: 45,
  fat_g: 0, confidence: 'high', created_at: '2026-12-22T12:00:00Z',
};

function setup(mealLog: MealLog | null = null, onCalculatePhoto = vi.fn()) {
  const card = (start: string, log = mealLog) => (
    <MealCard slot="lunch" mealLog={log} foods={log ? [RICE] : []} slotTimes={times(start)} onCalculate={vi.fn()}
      onCalculatePhoto={onCalculatePhoto} onSave={vi.fn()} onClear={vi.fn()} />
  );
  const { rerender } = render(card('12:00'));
  return { user: userEvent.setup(), rerender: (start: string, log?: MealLog | null) => rerender(card(start, log)) };
}
const open = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: /^Add Lunch/i }));
const time = () => screen.getByLabelText('Lunch time');

it('keeps a typed description and moves only the untouched time', async () => {
  const { user, rerender } = setup();
  await open(user);
  await user.type(screen.getByLabelText('Lunch description'), 'two eggs');
  rerender('13:30');
  expect(screen.getByLabelText('Lunch description')).toHaveValue('two eggs');
  expect(time()).toHaveValue('13:30');
});

it('keeps foods and a time the user chose', async () => {
  const { user, rerender } = setup();
  await open(user);
  await user.click(screen.getByRole('button', { name: /add food manually/i }));
  await user.type(screen.getByLabelText('Food name'), 'Eggs');
  await user.clear(time());
  await user.type(time(), '12:20');
  rerender('13:30');
  expect(screen.getByLabelText('Food name')).toHaveValue('Eggs');
  expect(time()).toHaveValue('12:20');
});

it('keeps an open edit and the time of a saved meal', async () => {
  const { user, rerender } = setup(SAVED);
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.clear(screen.getByLabelText('Food name'));
  await user.type(screen.getByLabelText('Food name'), 'Brown rice');
  rerender('13:30');
  expect(screen.getByLabelText('Food name')).toHaveValue('Brown rice');
  expect(time()).toHaveValue('12:00');
});

it('shows the new default for a saved meal without a time', () => {
  const { rerender } = setup({ ...SAVED, meal_time: null });
  rerender('13:30');
  expect(time()).toHaveValue('13:30');
});

it('does not stop a photo analysis', async () => {
  const onCalculatePhoto = vi.fn((..._args: unknown[]) => new Promise<never>(() => {}));
  const { user, rerender } = setup(null, onCalculatePhoto);
  await open(user);
  await user.upload(screen.getByLabelText('Choose photo'), new File(['x'], 'plate.jpg', { type: 'image/jpeg' }));
  await user.click(screen.getByRole('button', { name: 'Analyze photo' }));
  rerender('13:30');
  expect((onCalculatePhoto.mock.calls[0][2] as AbortSignal).aborted).toBe(false);
});

it('still starts over when the meal itself is gone', async () => {
  const { user, rerender } = setup(SAVED);
  rerender('13:30', null);
  await open(user);
  expect(screen.getByLabelText('Lunch description')).toHaveValue('');
  expect(time()).toHaveValue('13:30');
});

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { MealCard } from './MealCard';

async function openLunch(onCalculatePhoto = vi.fn()) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onCalculate = vi.fn();
  const user = userEvent.setup();
  render(<MealCard slot="lunch" mealLog={null} foods={[]} onClear={vi.fn()}
    onCalculate={onCalculate} onCalculatePhoto={onCalculatePhoto} onSave={onSave} />);
  await user.click(screen.getByRole('button', { name: /^Add Lunch/i }));
  return { user, onSave, onCalculate };
}

it('reviews editable photo estimates without a description and only saves meal details on Save', async () => {
  const photo = new File(['test file'], 'plate.jpg', { type: 'image/jpeg' });
  const onCalculatePhoto = vi.fn().mockResolvedValue({ foods: [{
    food_name: 'Chicken', quantity: 1, unit: 'piece', calories: 165,
    protein_g: 31, carbs_g: 0, fat_g: 3.6, confidence: 'low',
  }] });
  const { user, onSave, onCalculate } = await openLunch(onCalculatePhoto);
  expect(screen.getByLabelText('Take photo')).toHaveAttribute('capture', 'environment');
  const library = screen.getByLabelText('Choose photo');
  expect(library).not.toHaveAttribute('capture');
  await user.upload(library, photo);
  expect(onCalculatePhoto).not.toHaveBeenCalled();
  expect(screen.getByText(/Analysis sends the photo to DeepInfra\./)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Analyze photo' }));
  expect(onCalculatePhoto).toHaveBeenCalledExactlyOnceWith(photo, 'lunch', expect.any(AbortSignal));
  expect(onCalculate).not.toHaveBeenCalled();
  expect(await screen.findByText('Uncertain estimate — check this food and portion.')).toBeVisible();
  expect(screen.queryByText('plate.jpg')).not.toBeInTheDocument();
  expect(onSave).not.toHaveBeenCalled();
  const calories = screen.getByLabelText('Cal');
  await user.clear(calories);
  await user.type(calories, '180');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith('lunch', {
    rawInput: '', mealTime: expect.any(String), foods: [{
      food_name: 'Chicken', quantity: 1, unit: 'piece', calories: 180,
      protein_g: 31, carbs_g: 0, fat_g: 3.6, confidence: 'low',
    }],
  });
});

it('scales only the corrected food when its quantity changes in the same unit', async () => {
  const photo = new File(['test file'], 'plate.jpg', { type: 'image/jpeg' });
  const onCalculatePhoto = vi.fn().mockResolvedValue({ foods: [
    { food_name: 'Rice', quantity: 1, unit: 'cup', calories: 205, protein_g: 4.2, carbs_g: 45, fat_g: 0.4, confidence: 'low' },
    { food_name: 'Chicken', quantity: 1, unit: 'piece', calories: 175, protein_g: 31, carbs_g: 0, fat_g: 4, confidence: 'medium' },
  ] });
  const { user } = await openLunch(onCalculatePhoto);
  await user.upload(screen.getByLabelText('Choose photo'), photo);
  await user.click(screen.getByRole('button', { name: 'Analyze photo' }));
  const [qty] = await screen.findAllByLabelText('Qty');
  await user.clear(qty);
  await user.type(qty, '0.5');
  expect(screen.getAllByLabelText('Cal')[0]).toHaveValue(103);
  expect(screen.getAllByLabelText('P (g)')[0]).toHaveValue(2.1);
  expect(screen.getAllByLabelText('C (g)')[0]).toHaveValue(22.5);
  expect(screen.getAllByLabelText('F (g)')[0]).toHaveValue(0.2);
  expect(screen.getAllByLabelText('Cal')[1]).toHaveValue(175);
  await user.clear(qty);
  await user.type(qty, '1');
  expect(screen.getAllByLabelText('Cal')[0]).toHaveValue(205);
  const [unit] = screen.getAllByLabelText('Unit');
  await user.clear(unit);
  await user.type(unit, 'g');
  await user.clear(qty);
  await user.type(qty, '160');
  expect(screen.getAllByLabelText('Cal')[0]).toHaveValue(205);
});

it('allows explicit retry after photo analysis fails and preserves manual entry', async () => {
  const photo = new File(['test file'], 'retry.jpg', { type: 'image/jpeg' });
  const onCalculatePhoto = vi.fn().mockRejectedValue(new Error('Photo analysis is unavailable.'));
  const { user, onSave } = await openLunch(onCalculatePhoto);
  await user.upload(screen.getByLabelText('Take photo'), photo);
  await user.click(screen.getByRole('button', { name: 'Analyze photo' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Photo analysis is unavailable.');
  await user.click(screen.getByRole('button', { name: 'Retry photo analysis' }));
  expect(onCalculatePhoto).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole('button', { name: /add food manually/i }));
  expect(screen.getByLabelText('Food name')).toBeVisible();
  expect(screen.queryByText('retry.jpg')).not.toBeInTheDocument();
  expect(onSave).not.toHaveBeenCalled();
});

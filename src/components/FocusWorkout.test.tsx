import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FocusWorkout } from './FocusWorkout';
import type { WorkoutExercise } from '~/lib/types';

function makeExercise(id: string, name: string): WorkoutExercise {
  return {
    exercise: {
      id,
      name,
      muscleGroup: 'chest',
      equipment: 'Barbell',
    },
    targetSets: 2,
    targetReps: 8,
    targetWeight: 185,
    sets: [
      { reps: 8, weight: 185, rir: 2, completed: false },
      { reps: 8, weight: 185, rir: 2, completed: false },
    ],
  };
}

describe('FocusWorkout', () => {
  it('lets the user edit reps, weight, and RIR before completing the set', async () => {
    const user = userEvent.setup();
    const onLogSet = vi.fn();
    render(
      <FocusWorkout
        exercises={[makeExercise('bench', 'Bench Press')]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={onLogSet}
        onNote={vi.fn()}
        pastBySlot={{}}
      />,
    );

    const repsInput = screen.getByLabelText('Reps');
    const weightInput = screen.getByLabelText('Weight (lb)');
    const rirInput = screen.getByLabelText('RIR');

    await user.clear(repsInput);
    await user.type(repsInput, '10');
    await user.clear(weightInput);
    await user.type(weightInput, '195');
    await user.clear(rirInput);
    await user.type(rirInput, '1');

    await user.click(screen.getByRole('button', { name: 'Complete set 1' }));
    expect(onLogSet).toHaveBeenCalledWith(0, 0, 10, 195, 1);
  });

  it('disables Previous on first exercise and Next on last exercise', () => {
    render(
      <FocusWorkout
        exercises={[makeExercise('bench', 'Bench Press')]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={vi.fn()}
        onNote={vi.fn()}
        pastBySlot={{}}
      />,
    );

    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});

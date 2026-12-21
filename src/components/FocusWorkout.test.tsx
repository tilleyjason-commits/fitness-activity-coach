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

  it('shows exercise complete and next-exercise action instead of overwriting a completed set', async () => {
    const user = userEvent.setup();
    const onLogSet = vi.fn();
    const onIndex = vi.fn();
    const completedFirst: WorkoutExercise = {
      exercise: { id: 'squat', name: 'Barbell Back Squat', muscleGroup: 'Legs', equipment: 'Barbell' },
      targetSets: 3,
      targetReps: 10,
      targetWeight: 135,
      sets: [
        { reps: 10, weight: 135, rir: 2, completed: true },
        { reps: 8, weight: 145, rir: 2, completed: true },
        { reps: 10, weight: 135, rir: 1, completed: true },
      ],
    };
    const openSecond = makeExercise('bench', 'Bench Press');

    render(
      <FocusWorkout
        exercises={[completedFirst, openSecond]}
        index={0}
        onIndex={onIndex}
        onLogSet={onLogSet}
        onNote={vi.fn()}
        pastBySlot={{}}
      />,
    );

    // Must never show a primary "Complete set" button that overwrites a done set.
    expect(screen.queryByRole('button', { name: /complete set/i })).not.toBeInTheDocument();
    expect(screen.getByText(/exercise complete/i)).toBeInTheDocument();

    // Offers a Next exercise action targeting the next incomplete exercise.
    await user.click(screen.getByRole('button', { name: /next exercise/i }));
    expect(onIndex).toHaveBeenCalledWith(1);
    expect(onLogSet).not.toHaveBeenCalled();

    // Editing a completed set is only possible through an explicit Edit affordance.
    await user.click(screen.getByRole('button', { name: /edit set 3/i }));
    const weightInput = screen.getByLabelText('Weight (lb)');
    await user.clear(weightInput);
    await user.type(weightInput, '155');
    await user.click(screen.getByRole('button', { name: /save set 3/i }));
    expect(onLogSet).toHaveBeenCalledWith(0, 2, 10, 155, 1);
  });

  it('shows workout-complete state with a finish path when all exercises are done', async () => {
    const user = userEvent.setup();
    const onFinish = vi.fn();
    const completedOnly: WorkoutExercise = {
      ...makeExercise('bench', 'Bench Press'),
      sets: [
        { reps: 8, weight: 185, rir: 2, completed: true },
        { reps: 8, weight: 185, rir: 1, completed: true },
      ],
    };

    render(
      <FocusWorkout
        exercises={[completedOnly]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={vi.fn()}
        onNote={vi.fn()}
        pastBySlot={{}}
        onFinish={onFinish}
      />,
    );

    expect(screen.queryByRole('button', { name: /complete set/i })).not.toBeInTheDocument();
    expect(screen.getByText(/workout complete/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /review & finish/i }));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('renders an accessible Done checkbox for cardio items in focus mode', async () => {
    const user = userEvent.setup();
    const onToggleCardio = vi.fn();
    render(
      <FocusWorkout
        exercises={[makeExercise('bench', 'Bench Press')]}
        cardioExercises={[
          {
            equipment: { id: 'treadmill', name: 'Treadmill', category: 'Machine', description: '' },
            durationMinutes: 20,
            distanceMiles: 1.5,
            completed: false,
          },
        ]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={vi.fn()}
        onNote={vi.fn()}
        onToggleCardio={onToggleCardio}
        pastBySlot={{}}
      />,
    );

    const checkbox = screen.getByRole('checkbox', { name: /mark treadmill done/i });
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    expect(onToggleCardio).toHaveBeenCalledWith(0);
  });

  it('drops an open edit when a different exercise takes the same index (Switch day)', async () => {
    const user = userEvent.setup();
    const onLogSet = vi.fn();
    const doneSquat: WorkoutExercise = {
      exercise: { id: 'squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
      targetSets: 3,
      targetReps: 10,
      targetWeight: 135,
      sets: [
        { reps: 10, weight: 135, rir: 2, completed: true },
        { reps: 10, weight: 135, rir: 2, completed: true },
        { reps: 10, weight: 135, rir: 2, completed: true },
      ],
    };
    const props = {
      index: 0,
      onIndex: vi.fn(),
      onLogSet,
      onNote: vi.fn(),
      pastBySlot: {},
    };
    const { rerender } = render(<FocusWorkout {...props} exercises={[doneSquat]} />);
    await user.click(screen.getByRole('button', { name: /edit set 3/i }));
    expect(screen.getByText(/editing set 3/i)).toBeInTheDocument();

    // Fewer sets: set 3 does not exist on the new exercise.
    rerender(<FocusWorkout {...props} exercises={[makeExercise('bench', 'Bench Press')]} />);
    expect(screen.queryByText(/editing set/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Complete set 1' })).toBeInTheDocument();

    // Same set count, but nothing logged: must not edit set 3 out of order.
    rerender(<FocusWorkout {...props} exercises={[doneSquat]} />);
    await user.click(screen.getByRole('button', { name: /edit set 3/i }));
    const freshRow: WorkoutExercise = {
      ...makeExercise('row', 'Barbell Row'),
      sets: [
        { reps: 8, weight: 95, rir: null, completed: false },
        { reps: 8, weight: 95, rir: null, completed: false },
        { reps: 8, weight: 95, rir: null, completed: false },
      ],
    };
    rerender(<FocusWorkout {...props} exercises={[freshRow]} />);
    expect(screen.queryByText(/editing set/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Complete set 1' }));
    expect(onLogSet).toHaveBeenCalledWith(0, 0, 8, 95, null);
  });

  it('displays and edits weights in kg in metric mode and stores lb without drift', async () => {
    const user = userEvent.setup();
    const onLogSet = vi.fn();
    const bench: WorkoutExercise = {
      ...makeExercise('bench', 'Bench Press'),
      sets: [
        { reps: 8, weight: 185, rir: 2, completed: true },
        { reps: 8, weight: 185, rir: 2, completed: false },
        { reps: 8, weight: 185, rir: 2, completed: false },
      ],
    };
    render(
      <FocusWorkout
        exercises={[bench]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={onLogSet}
        onNote={vi.fn()}
        pastBySlot={{ 'bench#0': [{ reps: 8, weight: 175, rir: 1 }, { reps: 8, weight: 175, rir: 1 }] }}
        units="metric"
      />,
    );

    expect(screen.queryByLabelText('Weight (lb)')).not.toBeInTheDocument();
    const weightInput = screen.getByLabelText('Weight (kg)') as HTMLInputElement;
    expect(weightInput.value).toBe('83.9');
    expect(screen.getByText(/Last time: 8 × 79\.4 kg/)).toBeInTheDocument();
    expect(screen.queryByText(/\blb\b/)).not.toBeInTheDocument();

    // Unchanged value keeps the original lb (no 185 -> 83.9 -> 185.0x drift).
    await user.click(screen.getByRole('button', { name: 'Complete set 2' }));
    expect(onLogSet).toHaveBeenLastCalledWith(0, 1, 8, 185, 2);

    // A typed kg value is converted to lb.
    await user.clear(weightInput);
    await user.type(weightInput, '90');
    await user.click(screen.getByRole('button', { name: 'Complete set 2' }));
    expect(onLogSet).toHaveBeenLastCalledWith(0, 1, 8, 198.4, 2);

    // The edit form for a completed set is in kg too.
    await user.click(screen.getByRole('button', { name: /edit set 1/i }));
    const editWeight = screen.getByLabelText('Weight (kg)') as HTMLInputElement;
    expect(editWeight.value).toBe('83.9');
    await user.click(screen.getByRole('button', { name: /save set 1/i }));
    expect(onLogSet).toHaveBeenLastCalledWith(0, 0, 8, 185, 2);
  });

  it('numbers completed working sets after warm-ups the way history does', async () => {
    const user = userEvent.setup();
    const onLogSet = vi.fn();
    const withWarmup: WorkoutExercise = {
      ...makeExercise('bench', 'Bench Press'),
      sets: [
        { reps: 10, weight: 95, rir: null, completed: true, setType: 'warmup' },
        { reps: 8, weight: 185, rir: 2, completed: true },
        { reps: 8, weight: 185, rir: 1, completed: true },
      ],
    };
    render(
      <FocusWorkout
        exercises={[withWarmup]}
        index={0}
        onIndex={vi.fn()}
        onLogSet={onLogSet}
        onNote={vi.fn()}
        pastBySlot={{}}
      />,
    );

    const list = screen.getByRole('list');
    expect(list).toHaveTextContent('Warm-up:');
    expect(list).toHaveTextContent('Set 1: 8 × 185 lb · RIR 2');
    expect(list).toHaveTextContent('Set 2: 8 × 185 lb · RIR 1');
    expect(list).not.toHaveTextContent('Set 3');

    // Editing working "Set 2" still writes array index 2.
    await user.click(screen.getByRole('button', { name: 'Edit set 2' }));
    await user.click(screen.getByRole('button', { name: /save set 2/i }));
    expect(onLogSet).toHaveBeenCalledWith(0, 2, 8, 185, 1);
  });
});

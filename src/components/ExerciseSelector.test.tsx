import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ExerciseSelector, type ExerciseInitialTargets } from '~/components/ExerciseSelector';
import type { Exercise } from '~/lib/types';

function renderSelector(props: {
  showRir?: boolean;
  addedIds?: string[];
  getInitialTargets?: (exercise: Exercise) => ExerciseInitialTargets | null;
} = {}) {
  const onAdd = vi.fn();
  const onAddCardio = vi.fn();
  render(<ExerciseSelector onAdd={onAdd} onAddCardio={onAddCardio} {...props} />);
  return { onAdd, onAddCardio };
}

describe('ExerciseSelector selection color role', () => {
  // Selection is not success: chips use the neutral filled treatment so
  // "selected" never reads as "complete" (emerald stays for actions/pass).
  it('marks the selected muscle-group chip with the neutral fill, not emerald', () => {
    renderSelector();
    const chips = screen.getAllByRole('tab');
    const selected = chips.find((chip) => chip.getAttribute('aria-selected') === 'true');
    expect(selected).toBeDefined();
    expect(selected?.className).not.toMatch(/emerald/);
    expect(selected?.className).toMatch(/chip-selected/);
  });
});

describe('ExerciseSelector commercial-gym catalog', () => {
  it('does not dump the full catalog until the user filters', () => {
    renderSelector();
    expect(screen.queryByRole('button', { name: /Chest Press Machine/i })).not.toBeInTheDocument();
    expect(
      screen.getByText(/Search by name, pick equipment, or choose a muscle group/i),
    ).toBeInTheDocument();
  });

  it('searches the full library and filters it by equipment', async () => {
    const user = userEvent.setup();
    renderSelector();

    expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');

    await user.type(screen.getByLabelText('Search exercises'), 'bench press');
    await user.selectOptions(screen.getByLabelText('Equipment'), 'Dumbbell');

    expect(
      screen.getByRole('button', { name: /^Dumbbell Bench Press Dumbbell · Chest$/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Incline Dumbbell Bench Press Dumbbell · Chest$/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Chest Press Machine/i })).not.toBeInTheDocument();
  });

  it('adds a filtered free-weight exercise with its equipment metadata', async () => {
    const user = userEvent.setup();
    const { onAdd, onAddCardio } = renderSelector();

    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));
    await user.click(screen.getByRole('button', { name: 'Add to Workout' }));

    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'barbell-back-squat',
        name: 'Barbell Back Squat',
        muscleGroup: 'Legs',
        equipment: 'Barbell',
      }),
      3,
      10,
      50,
    );
    expect(onAddCardio).not.toHaveBeenCalled();
  });
});

describe('ExerciseSelector full-screen configure step', () => {
  it('opens a full-screen modal dialog on tap and preserves list filters on Back', async () => {
    const user = userEvent.setup();
    renderSelector({ showRir: true });

    await user.type(screen.getByLabelText('Search exercises'), 'bench press');
    await user.selectOptions(screen.getByLabelText('Equipment'), 'Dumbbell');
    await user.click(screen.getByRole('button', { name: /^Dumbbell Bench Press Dumbbell · Chest$/i }));

    const dialog = screen.getByRole('dialog', { name: 'Dumbbell Bench Press' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Inline form cue & substitutes expands inside the same dialog (no stacked second dialog).
    await user.click(within(dialog).getByRole('button', { name: /Form cue & substitutes/i }));
    expect(within(dialog).getByText(/If this station is taken/i)).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    await user.click(within(dialog).getByRole('button', { name: /Back to exercises/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Search exercises')).toHaveValue('bench press');
    expect(screen.getByLabelText('Equipment')).toHaveValue('Dumbbell');
  });

  it('configures uniform sets, reps, weight, and RIR when showRir is enabled and hides RIR otherwise', async () => {
    const user = userEvent.setup();
    const { onAdd } = renderSelector({ showRir: true });

    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    await user.click(within(dialog).getByRole('button', { name: 'Increase sets' }));
    await user.click(within(dialog).getByRole('button', { name: 'Decrease reps' }));
    const weightInput = within(dialog).getByLabelText('Weight (lb)');
    await user.clear(weightInput);
    await user.type(weightInput, '185');
    await user.click(within(dialog).getByRole('button', { name: 'Decrease RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'barbell-back-squat' }),
      4,
      9,
      185,
      1,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('allows clearing RIR to null and stepping back from unset to 2', async () => {
    const user = userEvent.setup();
    const { onAdd } = renderSelector({ showRir: true });

    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    await user.click(within(dialog).getByRole('button', { name: 'Clear RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(onAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'barbell-back-squat' }),
      3,
      10,
      50,
      null,
    );

    // Reopen, clear, then tap + to confirm unset steps to 2.
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));
    const reopened = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    await user.click(within(reopened).getByRole('button', { name: 'Clear RIR' }));
    await user.click(within(reopened).getByRole('button', { name: 'Increase RIR' }));
    await user.click(within(reopened).getByRole('button', { name: 'Add to Workout' }));

    expect(onAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'barbell-back-squat' }),
      3,
      10,
      50,
      2,
    );
  });

  it('pre-populates from getInitialTargets and submits overridden values', async () => {
    const user = userEvent.setup();
    const { onAdd } = renderSelector({
      showRir: true,
      getInitialTargets: () => ({ sets: 4, reps: 8, weight: 165, rir: 1, fromHistory: true }),
    });

    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    const note = within(dialog).getByText(/Pre-filled from your last session/i);
    // Below the button, so the note cannot push the button behind the phone keyboard.
    expect(
      within(dialog).getByRole('button', { name: 'Add to Workout' }).compareDocumentPosition(note) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(dialog).getByLabelText('Weight (lb)')).toHaveValue(165);

    await user.click(within(dialog).getByRole('button', { name: 'Increase RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'barbell-back-squat' }),
      4,
      8,
      165,
      2,
    );
  });

  it('places the add button right after the targets, before the form cue, in the scrolling content', async () => {
    const user = userEvent.setup();
    renderSelector({ showRir: true });

    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    const names = within(dialog)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent);
    expect(names.slice(-3)).toEqual(['Increase RIR', 'Add to Workout', 'Form cue & substitutes']);

    // A pinned footer puts a screen-height gap above the button and hides it behind the phone keyboard.
    expect(dialog.querySelector('footer')).toBeNull();
  });

  it('opens the configure dialog for cardio equipment and submits duration and miles', async () => {
    const user = userEvent.setup();
    const { onAddCardio } = renderSelector({ showRir: true });

    await user.click(screen.getByRole('tab', { name: 'Cardio' }));
    await user.click(screen.getByRole('button', { name: /^Treadmill$/i }));

    const dialog = screen.getByRole('dialog', { name: /^Treadmill$/i });
    await user.click(within(dialog).getByRole('button', { name: 'Increase duration' }));
    await user.click(within(dialog).getByRole('button', { name: 'Increase miles' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(onAddCardio).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Treadmill' }),
      35,
      0.25,
    );
  });
});

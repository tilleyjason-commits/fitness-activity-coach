import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkoutHistory } from './WorkoutHistory';
import type { WorkoutHistoryEntry } from '~/lib/types';

function makeHistoryEntry(overrides: Partial<WorkoutHistoryEntry> = {}): WorkoutHistoryEntry {
  return {
    id: 'w-1',
    date: '2026-12-20',
    loggedAt: '2026-12-20T18:00:00.000Z',
    totalSets: 3,
    completedSets: 3,
    totalCardioMinutes: 0,
    totalCardioMiles: 0,
    cardioExercises: [],
    exercises: [
      {
        exercise: { id: 'squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
        targetSets: 3,
        targetReps: 10,
        targetWeight: 135,
        sets: [
          { reps: 10, weight: 135, rir: 2, completed: true },
          { reps: 8, weight: 145, rir: 2, completed: true },
          { reps: 10, weight: 155, rir: 1, completed: true },
        ],
      },
    ],
    ...overrides,
  };
}

describe('WorkoutHistory actual logged sets and units', () => {
  it('shows actual logged sets and summary in lb instead of planned targets', async () => {
    const user = userEvent.setup();
    render(
      <WorkoutHistory
        history={[makeHistoryEntry()]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        units="us"
      />,
    );

    await user.click(screen.getByRole('button', { name: /dec 20, 2026/i }));

    expect(screen.getByText(/3 sets · best 10 × 155 lb/i)).toBeInTheDocument();
    expect(screen.getByText(/10 × 135 lb · RIR 2/)).toBeInTheDocument();
    expect(screen.getByText(/8 × 145 lb · RIR 2/)).toBeInTheDocument();
    expect(screen.getByText(/10 × 155 lb · RIR 1/)).toBeInTheDocument();
    expect(screen.queryByText(/3 × 10 · 135 lb/)).not.toBeInTheDocument();
  });

  it('converts logged sets and summary to kg in metric mode with no hard-coded lb', async () => {
    const user = userEvent.setup();
    render(
      <WorkoutHistory
        history={[makeHistoryEntry()]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        units="metric"
      />,
    );

    await user.click(screen.getByRole('button', { name: /dec 20, 2026/i }));

    // 135 lb -> 61.2 kg, 145 lb -> 65.8 kg, 155 lb -> 70.3 kg
    expect(screen.getByText(/3 sets · best 10 × 70\.3 kg/i)).toBeInTheDocument();
    expect(screen.getByText(/10 × 61\.2 kg · RIR 2/)).toBeInTheDocument();
    expect(screen.getByText(/8 × 65\.8 kg · RIR 2/)).toBeInTheDocument();
    expect(screen.getByText(/10 × 70\.3 kg · RIR 1/)).toBeInTheDocument();
    expect(screen.queryByText(/\blb\b/)).not.toBeInTheDocument();
  });

  it('keeps warm-up vs working set distinction', async () => {
    const user = userEvent.setup();
    const entry = makeHistoryEntry({
      totalSets: 3,
      completedSets: 3,
      exercises: [
        {
          exercise: { id: 'bench', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 3,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 12, weight: 45, rir: null, completed: true, setType: 'warmup' },
            { reps: 8, weight: 185, rir: 2, completed: true, setType: 'working' },
            { reps: 8, weight: 195, rir: 1, completed: true, setType: 'working' },
          ],
        },
      ],
    });
    render(
      <WorkoutHistory
        history={[entry]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        units="us"
      />,
    );

    await user.click(screen.getByRole('button', { name: /dec 20, 2026/i }));

    expect(screen.getByText(/2 working · 1 warm-up · best 8 × 195 lb/i)).toBeInTheDocument();
    const items = screen.getAllByRole('listitem').map((el) => el.textContent ?? '');
    expect(items.some((text) => /warm-up:.*12 × 45 lb/i.test(text))).toBe(true);
    expect(items.some((text) => /set 1:.*8 × 185 lb · RIR 2/i.test(text))).toBe(true);
    expect(items.some((text) => /set 2:.*8 × 195 lb · RIR 1/i.test(text))).toBe(true);
  });

  it('falls back gracefully for legacy rows without set detail in both lb and kg', async () => {
    const user = userEvent.setup();
    const legacy = makeHistoryEntry({
      exercises: [
        {
          exercise: { id: 'row', name: 'Barbell Row', muscleGroup: 'Back' },
          targetSets: 3,
          targetReps: 10,
          targetWeight: 135,
          sets: [],
        },
      ],
    });

    const { rerender } = render(
      <WorkoutHistory
        history={[legacy]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        units="us"
      />,
    );

    await user.click(screen.getByRole('button', { name: /dec 20, 2026/i }));
    expect(screen.getByText(/3 × 10 · 135 lb/)).toBeInTheDocument();

    rerender(
      <WorkoutHistory
        history={[legacy]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        units="metric"
      />,
    );
    expect(screen.getByText(/3 × 10 · 61\.2 kg/)).toBeInTheDocument();
    expect(screen.queryByText(/\blb\b/)).not.toBeInTheDocument();
  });
});

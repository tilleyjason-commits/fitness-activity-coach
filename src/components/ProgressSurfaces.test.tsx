import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { format } from 'date-fns';
import { ProgressSurfaces } from './ProgressSurfaces';
import { ProfileProvider } from '~/context/ProfileContext';

const AUTH_VALUE = { user: { id: 'u1' } };
const getWorkoutHistoryMock = vi.fn();
const listMeasurementsMock = vi.fn();
const listPhotosMock = vi.fn();

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

vi.mock('~/lib/workout-repo', () => ({
  getWorkoutHistory: (...args: unknown[]) => getWorkoutHistoryMock(...args),
}));

vi.mock('~/lib/plan-repo', () => ({
  listMeasurements: (...args: unknown[]) => listMeasurementsMock(...args),
  listPhotos: (...args: unknown[]) => listPhotosMock(...args),
  PHOTO_MAX_BYTES: 10 * 1024 * 1024,
  PHOTO_MAX_SOURCE_BYTES: 25 * 1024 * 1024,
}));

describe('ProgressSurfaces', () => {
  beforeEach(() => {
    getWorkoutHistoryMock.mockReset().mockResolvedValue([]);
    listMeasurementsMock.mockReset().mockResolvedValue([]);
    listPhotosMock.mockReset().mockResolvedValue([]);
  });

  it('supports month navigation and accessible dot markers on the calendar lens', async () => {
    const user = userEvent.setup();
    const today = format(new Date(), 'yyyy-MM-dd');
    getWorkoutHistoryMock.mockResolvedValue([
      {
        id: 'w1',
        date: today,
        exercises: [
          {
            exercise: { id: 'bench', name: 'Bench Press', muscleGroup: 'chest', equipment: 'barbell', },
            targetSets: 3,
            targetReps: 8,
            targetWeight: 185,
            sets: [{ reps: 8, weight: 185, rir: 2, completed: true }],
          },
        ],
        cardioExercises: [],
      },
    ]);

    render(
      <ProfileProvider userId="u1" initialProfile={null}>
        <ProgressSurfaces lens="calendar" />
      </ProfileProvider>,
    );

    const markedDay = await screen.findByRole('button', { name: `${today}: workout` });
    expect(markedDay).toBeInTheDocument();
    // Raw text words should not be crammed inside the calendar day cell.
    expect(markedDay.textContent).not.toContain('workout');

    const prevMonthBtn = screen.getByRole('button', { name: 'Previous month' });
    const currentHeading = screen.getByRole('heading', { level: 2, name: format(new Date(), 'MMMM yyyy') });
    expect(currentHeading).toBeInTheDocument();

    await user.click(prevMonthBtn);
    expect(screen.queryByRole('heading', { level: 2, name: format(new Date(), 'MMMM yyyy') })).not.toBeInTheDocument();
  });

  it('renders movement balance and empty states on the strength insights lens', async () => {
    render(
      <ProfileProvider userId="u1" initialProfile={null}>
        <ProgressSurfaces lens="strength" />
      </ProfileProvider>,
    );

    expect(await screen.findByRole('region', { name: 'Movement balance' })).toBeInTheDocument();
    expect(screen.getByText(/Log completed workouts to see your volume distribution/i)).toBeInTheDocument();
    expect(screen.getByText(/Complete weighted sets to track estimated one-rep maxes/i)).toBeInTheDocument();
  });
});

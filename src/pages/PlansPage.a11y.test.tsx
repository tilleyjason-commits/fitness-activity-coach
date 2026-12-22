import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PlansPage from '~/pages/PlansPage';

const AUTH_VALUE = {
  user: { id: 'user-1', email: 't@t.com' },
  session: null,
  loading: false,
  signIn: async () => null,
  signUp: async () => null,
  signOut: async () => {},
};
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

vi.mock('~/lib/plan-repo', async (importActual) => ({
  ...(await importActual<typeof import('~/lib/plan-repo')>()),
  listPlans: vi.fn().mockResolvedValue([]),
  listCustomExercises: vi.fn().mockResolvedValue([]),
  getPlan: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  saveCustomExercise: vi.fn(),
}));

vi.mock('~/lib/workout-repo', () => ({
  getWorkoutHistory: vi.fn().mockResolvedValue([]),
  saveWorkoutState: vi.fn(),
}));

describe('PlansPage accessibility', () => {
  it('gives the Rest day checkbox an enlarged control and 44px label hit area', async () => {
    render(
      <MemoryRouter initialEntries={['/plans']}>
        <PlansPage />
      </MemoryRouter>,
    );

    const checkbox = await screen.findByRole('checkbox', { name: /rest day/i });
    expect(checkbox).toHaveClass('h-6', 'w-6');
    expect(checkbox.closest('label')).toHaveClass('min-h-11');
  });
});

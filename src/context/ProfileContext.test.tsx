import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProfileProvider, useProfile } from './ProfileContext';
import type { Profile } from '~/lib/types';

const getProfileMock = vi.fn();
const AUTH_VALUE = { user: { id: 'u1' } };

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

vi.mock('~/lib/db', () => ({
  getProfile: (...args: unknown[]) => getProfileMock(...args),
}));

const BASE_PROFILE: Profile = {
  id: 'p1',
  user_id: 'u1',
  age: 35,
  height_cm: 180,
  weight_lb: 190,
  bodyfat_pct: 18,
  goal_bodyfat_pct: 14,
  goal_weight_lb: 180,
  training_years: 4,
  training_time: '11:00',
};

function Probe() {
  const { profile, loaded, setProfile } = useProfile();
  return (
    <div>
      <span data-testid="loaded">{String(loaded)}</span>
      <span data-testid="weight">{profile?.weight_lb ?? 'none'}</span>
      <button
        type="button"
        onClick={() => setProfile({ ...BASE_PROFILE, weight_lb: 185 })}
      >
        Update
      </button>
    </div>
  );
}

describe('ProfileContext', () => {
  beforeEach(() => {
    getProfileMock.mockReset();
  });

  it('reuses the provider profile without calling getProfile and propagates updates', async () => {
    const user = userEvent.setup();
    render(
      <ProfileProvider userId="u1" initialProfile={BASE_PROFILE}>
        <Probe />
      </ProfileProvider>,
    );

    expect(screen.getByTestId('loaded')).toHaveTextContent('true');
    expect(screen.getByTestId('weight')).toHaveTextContent('190');
    expect(getProfileMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Update' }));
    expect(screen.getByTestId('weight')).toHaveTextContent('185');
  });

  it('falls back to getProfile when rendered outside ProfileProvider', async () => {
    getProfileMock.mockResolvedValueOnce(BASE_PROFILE);
    render(<Probe />);

    await waitFor(() => {
      expect(screen.getByTestId('loaded')).toHaveTextContent('true');
    });
    expect(screen.getByTestId('weight')).toHaveTextContent('190');
    expect(getProfileMock).toHaveBeenCalledWith('u1');
  });
});

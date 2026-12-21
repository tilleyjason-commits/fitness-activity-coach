import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Login from '~/pages/Login';
import {
  consumePostLogoutNotice,
  peekPostLogoutNotice,
  setPostLogoutNotice,
} from '~/lib/account-device-data';

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: null,
    loading: false,
    signIn: vi.fn(),
    signUp: vi.fn(),
    resetPassword: vi.fn(),
  }),
}));

vi.mock('~/lib/supabase', () => ({ isSupabaseConfigured: true }));

beforeEach(() => {
  consumePostLogoutNotice();
});

describe('Login post-logout notice', () => {
  it('keeps the notice under StrictMode double render and double effects', () => {
    setPostLogoutNotice('Your account has been deleted.', 'info');

    render(
      <StrictMode>
        <MemoryRouter>
          <Login />
        </MemoryRouter>
      </StrictMode>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Your account has been deleted.');
    // Shown once: the handoff is cleared so a later visit does not repeat it.
    expect(peekPostLogoutNotice()).toBeNull();
  });

  it('shows a notice that is set after /login already mounted', () => {
    render(
      <MemoryRouter>
        <Login />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    act(() => {
      setPostLogoutNotice('This device is signed out, but other devices could not be signed out.', 'warning');
    });

    expect(screen.getByRole('status')).toHaveTextContent(/other devices could not be signed out/i);
    expect(peekPostLogoutNotice()).toBeNull();
  });
});

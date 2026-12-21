import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Settings from '~/pages/Settings';
import Login from '~/pages/Login';
import { consumePostLogoutNotice } from '~/lib/account-device-data';

// Real plan-repo + device cleanup; only the Supabase client is faked. The
// delete_own_account RPC commits but its response is lost.

const { rpcMock, getUserMock, signOutMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  getUserMock: vi.fn(),
  signOutMock: vi.fn(),
}));

const authState = {
  user: { id: 'user-1', email: 'u1@example.com' } as { id: string; email: string } | null,
  loading: false,
  signOut: (...args: unknown[]) => signOutMock(...args),
  signIn: vi.fn(),
  signUp: vi.fn(),
  resetPassword: vi.fn(),
};

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('~/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      getSession: () => Promise.resolve({ data: { session: { user: { id: 'user-1' } } } }),
      getUser: (...args: unknown[]) => getUserMock(...args),
    },
    storage: {
      from: () => ({
        list: () => Promise.resolve({ data: [], error: null }),
        remove: () => Promise.resolve({ data: [], error: null }),
      }),
    },
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

vi.mock('~/lib/db', () => ({
  getProfile: () => Promise.resolve(null),
  getPreferredUnits: () => Promise.resolve('us'),
  savePreferredUnits: vi.fn(),
  upsertProfile: vi.fn(),
}));

function renderSettingsWithLogin() {
  return render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="/settings" element={<Settings />} />
        <Route path="/login" element={<Login />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  consumePostLogoutNotice();
  authState.user = { id: 'user-1', email: 'u1@example.com' };
  signOutMock.mockImplementation(async () => {
    authState.user = null;
  });
});

describe('Settings account deletion with a lost RPC response', () => {
  it('confirms with getUser, then cleans this device and signs out', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    localStorage.setItem('fac-workout-draft-v1:user-1', '{}');
    localStorage.setItem('fac-meal-favorites-v1:user-2', JSON.stringify([{ id: 'f2' }]));
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthApiError', status: 403, code: 'user_not_found', message: 'User from sub claim in JWT does not exist' },
    });

    const user = userEvent.setup();
    renderSettingsWithLogin();
    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    expect(await screen.findByText(/your account has been deleted/i)).toBeInTheDocument();
    expect(screen.queryByText(/could not delete your account/i)).not.toBeInTheDocument();
    await waitFor(() => expect(signOutMock).toHaveBeenCalledExactlyOnceWith('local'));
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-workout-draft-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-pending-account-deletion-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-2')).not.toBeNull();
  });

  it('keeps device data and shows plain copy when getUser shows the account still exists', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null });

    const user = userEvent.setup();
    renderSettingsWithLogin();
    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not delete your account/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/failed to fetch/i);
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
    expect(localStorage.getItem('fac-pending-account-deletion-v1:user-1')).toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Settings from '~/pages/Settings';
import Login from '~/pages/Login';
import { consumePostLogoutNotice } from '~/lib/account-device-data';

const signOutMock = vi.fn();
const deleteOwnAccountMock = vi.fn();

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

vi.mock('~/lib/supabase', () => ({ isSupabaseConfigured: true }));

vi.mock('~/lib/db', () => ({
  getProfile: () => Promise.resolve(null),
  getPreferredUnits: () => Promise.resolve('us'),
  savePreferredUnits: vi.fn(),
  upsertProfile: vi.fn(),
}));

vi.mock('~/lib/plan-repo', () => ({
  deleteOwnAccount: (...args: unknown[]) => deleteOwnAccountMock(...args),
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
  vi.restoreAllMocks();
  localStorage.clear();
  consumePostLogoutNotice();
  authState.user = { id: 'user-1', email: 'u1@example.com' };
  signOutMock.mockResolvedValue(undefined);
  deleteOwnAccountMock.mockResolvedValue(undefined);
});

describe('Settings sign-out controls', () => {
  it('normal Log out signs out locally and preserves local offline data', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.click(screen.getByRole('button', { name: /^log out$/i }));

    expect(signOutMock).toHaveBeenCalledExactlyOnceWith('local');
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
  });

  it('offers Log out everywhere using global scope with explanatory copy', async () => {
    const user = userEvent.setup();
    renderSettingsWithLogin();

    // Other devices keep a valid access token until it expires (up to an hour).
    expect(
      screen.getByText('Signs you out here now and on your other devices within the hour.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/all other browsers or devices/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /log out everywhere/i }));

    expect(signOutMock).toHaveBeenCalledExactlyOnceWith('global');
  });

  it('surfaces a plain error alert when global sign-out fails and this device is still signed in', async () => {
    // AuthContext only rejects when auth-js left the session in place (it
    // failed before clearing anything). The cleared-session case is covered
    // end to end in Settings.global-signout.test.tsx.
    signOutMock.mockRejectedValueOnce(new Error('Could not log out other devices. Check your connection and try again.'));
    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.click(screen.getByRole('button', { name: /log out everywhere/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not log out other devices/i);
  });
});

describe('Settings account deletion', () => {
  it('deletes account, clears only this user device data, and signs out locally', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    localStorage.setItem('fac-profile-complete-v1:user-1', '1');
    localStorage.setItem('fac-meal-favorites-v1:user-2', JSON.stringify([{ id: 'f2' }]));
    signOutMock.mockImplementationOnce(async () => {
      authState.user = null;
    });

    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    await waitFor(() => expect(deleteOwnAccountMock).toHaveBeenCalledExactlyOnceWith('user-1'));
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-profile-complete-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-2')).not.toBeNull();
    expect(signOutMock).toHaveBeenCalledExactlyOnceWith('local');
  });

  it('cleans device data again after sign-out, catching a late autosave rewrite', async () => {
    localStorage.setItem('fac-workout-draft-v1:user-1', '{"v":1}');
    signOutMock.mockImplementationOnce(async () => {
      // A pending autosave/flush lands while auth is tearing down.
      localStorage.setItem('fac-workout-draft-v1:user-1', '{"v":2}');
      localStorage.setItem('fac-meal-offline-queue-v1:user-1', '[{"userId":"user-1"}]');
      authState.user = null;
    });

    const user = userEvent.setup();
    renderSettingsWithLogin();
    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    await waitFor(() => expect(signOutMock).toHaveBeenCalledExactlyOnceWith('local'));
    await waitFor(() => expect(localStorage.getItem('fac-workout-draft-v1:user-1')).toBeNull());
    expect(localStorage.getItem('fac-meal-offline-queue-v1:user-1')).toBeNull();
  });

  it('prevents double submit while deletion is in flight', async () => {
    let resolveDelete!: () => void;
    deleteOwnAccountMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveDelete = resolve; }),
    );
    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    const button = screen.getByRole('button', { name: /delete account/i });
    await user.click(button);
    expect(button).toBeDisabled();
    await user.click(button);
    expect(deleteOwnAccountMock).toHaveBeenCalledTimes(1);

    resolveDelete();
    await waitFor(() => expect(signOutMock).toHaveBeenCalledTimes(1));
  });

  it('keeps device data and shows an alert when server deletion fails', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    deleteOwnAccountMock.mockRejectedValueOnce(new Error('Could not delete your account right now.'));
    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not delete your account/i);
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it('reports device-cleanup failure separately from confirmed server deletion', async () => {
    localStorage.setItem('fac-meal-favorites-v1:user-1', JSON.stringify([{ id: 'f1' }]));
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    signOutMock.mockImplementationOnce(async () => {
      authState.user = null;
    });

    const user = userEvent.setup();
    renderSettingsWithLogin();

    await user.type(screen.getByLabelText(/type delete/i), 'DELETE');
    await user.click(screen.getByRole('button', { name: /delete account/i }));

    // Navigates to /login and displays the separate device-cleanup warning, NOT a delete-failed retry error
    expect(await screen.findByText(/your account was deleted/i)).toBeInTheDocument();
    expect(screen.getByText(/browser|device/i)).toBeInTheDocument();
    expect(screen.queryByText(/could not delete your account/i)).not.toBeInTheDocument();
    expect(signOutMock).toHaveBeenCalledExactlyOnceWith('local');
  });
});

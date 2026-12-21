import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from '~/context/AuthContext';
import { consumePostLogoutNotice } from '~/lib/account-device-data';

// Safety net for a deletion whose RPC response was lost: a pending-deletion
// marker is resolved on the next app start or SIGNED_OUT event.

const { getSessionMock, getUserMock, signOutMock, authListeners } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  getUserMock: vi.fn(),
  signOutMock: vi.fn(),
  authListeners: [] as Array<(event: string, session: unknown) => void>,
}));

vi.mock('~/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => getSessionMock(),
      getUser: (...args: unknown[]) => getUserMock(...args),
      signOut: (...args: unknown[]) => signOutMock(...args),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authListeners.push(cb);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
    },
  },
}));

const MARKER_1 = 'fac-pending-account-deletion-v1:user-1';
const SESSION_1 = { access_token: 'tok-1', user: { id: 'user-1' } };
const USER_NOT_FOUND = {
  data: { user: null },
  error: { name: 'AuthApiError', status: 403, code: 'user_not_found', message: 'User from sub claim in JWT does not exist' },
};

function Probe() {
  const { user, loading } = useAuth();
  return <p>{loading ? 'loading' : user ? `signed in as ${user.id}` : 'signed out'}</p>;
}

function seedDeviceData() {
  localStorage.setItem(MARKER_1, '1');
  localStorage.setItem('fac-meal-favorites-v1:user-1', '[]');
  localStorage.setItem('fac-workout-offline-queue-v1:user-1', '[]');
  localStorage.setItem('fac-meal-favorites-v1:user-2', '[]');
}

beforeEach(() => {
  vi.clearAllMocks();
  authListeners.length = 0;
  localStorage.clear();
  consumePostLogoutNotice();
  getSessionMock.mockResolvedValue({ data: { session: SESSION_1 }, error: null });
  getUserMock.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
  signOutMock.mockImplementation(async () => {
    for (const listener of authListeners) listener('SIGNED_OUT', null);
    return { error: null };
  });
});

describe('pending account deletion safety net', () => {
  it('on app start, cleans this device and signs out when getUser confirms the user is gone', async () => {
    seedDeviceData();
    getUserMock.mockResolvedValueOnce(USER_NOT_FOUND);

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(localStorage.getItem(MARKER_1)).toBeNull());
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-workout-offline-queue-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-2')).not.toBeNull();
    await waitFor(() => expect(signOutMock).toHaveBeenCalledWith({ scope: 'local' }));
    expect(await screen.findByText('signed out')).toBeInTheDocument();
    expect(consumePostLogoutNotice()?.text).toMatch(/your account has been deleted/i);
  });

  it('on app start, removes only the marker when the user still exists', async () => {
    seedDeviceData();

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(localStorage.getItem(MARKER_1)).toBeNull());
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
    expect(localStorage.getItem('fac-workout-offline-queue-v1:user-1')).not.toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it('on app start, keeps everything when getUser cannot answer', async () => {
    seedDeviceData();
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' },
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(getUserMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(localStorage.getItem(MARKER_1)).not.toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it('does nothing for another account signed in on this device', async () => {
    seedDeviceData();
    getSessionMock.mockResolvedValueOnce({
      data: { session: { access_token: 'tok-2', user: { id: 'user-2' } } },
      error: null,
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    expect(await screen.findByText('signed in as user-2')).toBeInTheDocument();
    await act(async () => {});
    expect(getUserMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(MARKER_1)).not.toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
  });

  it('on SIGNED_OUT, checks the previous access token and cleans up when the user is gone', async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    expect(await screen.findByText('signed in as user-1')).toBeInTheDocument();
    expect(getUserMock).not.toHaveBeenCalled();

    // The deletion's response was lost; later the dead refresh token signs the user out.
    seedDeviceData();
    getUserMock.mockResolvedValueOnce(USER_NOT_FOUND);
    act(() => {
      for (const listener of authListeners) listener('SIGNED_OUT', null);
    });

    await waitFor(() => expect(localStorage.getItem(MARKER_1)).toBeNull());
    expect(getUserMock).toHaveBeenCalledWith('tok-1');
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-2')).not.toBeNull();
  });

  it('with no session, cleans up the single marker when the refresh failed with user_not_found', async () => {
    seedDeviceData();
    getSessionMock.mockResolvedValueOnce({
      data: { session: null },
      error: { name: 'AuthApiError', status: 403, code: 'user_not_found', message: 'User not found' },
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(localStorage.getItem(MARKER_1)).toBeNull());
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-2')).not.toBeNull();
  });

  it('with no session and an unrelated refresh error, keeps the marker', async () => {
    seedDeviceData();
    getSessionMock.mockResolvedValueOnce({
      data: { session: null },
      error: { name: 'AuthApiError', status: 400, code: 'refresh_token_not_found', message: 'Invalid Refresh Token' },
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    expect(await screen.findByText('signed out')).toBeInTheDocument();
    await act(async () => {});
    expect(localStorage.getItem(MARKER_1)).not.toBeNull();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).not.toBeNull();
  });
});

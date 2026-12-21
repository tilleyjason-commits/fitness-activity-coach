import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider, useAuth } from '~/context/AuthContext';
import { consumePostLogoutNotice } from '~/lib/account-device-data';

const { signOutMock, getSessionMock, authListeners } = vi.hoisted(() => ({
  signOutMock: vi.fn(),
  getSessionMock: vi.fn(),
  authListeners: [] as Array<(event: string, session: unknown) => void>,
}));

vi.mock('~/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => getSessionMock(),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authListeners.push(cb);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signOut: (...args: unknown[]) => signOutMock(...args),
    },
  },
}));

const SESSION = { access_token: 'token-1', user: { id: 'user-1' } };

function emit(event: string, session: unknown) {
  for (const listener of authListeners) listener(event, session);
}

function Probe({ onGlobalError }: { onGlobalError?: (e: unknown) => void }) {
  const { signOut, user } = useAuth();
  return (
    <div>
      <p>{user ? `signed in as ${user.id}` : 'signed out'}</p>
      <button type="button" onClick={() => void signOut()}>
        Default sign out
      </button>
      <button type="button" onClick={() => void signOut('local')}>
        Local sign out
      </button>
      <button
        type="button"
        onClick={() =>
          void signOut('global').then(
            () => onGlobalError?.(null),
            (e: unknown) => onGlobalError?.(e),
          )
        }
      >
        Global sign out
      </button>
    </div>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  authListeners.length = 0;
  consumePostLogoutNotice();
  getSessionMock.mockResolvedValue({ data: { session: SESSION } });
  signOutMock.mockResolvedValue({ error: null });
});

describe('AuthProvider signOut scopes', () => {
  it('defaults signOut() to local scope so other devices stay signed in', async () => {
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Default sign out' }));
    expect(signOutMock).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('passes global scope when signOut("global") is requested', async () => {
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Global sign out' }));
    expect(signOutMock).toHaveBeenCalledWith({ scope: 'global' });
    expect(consumePostLogoutNotice()).toBeNull();
  });

  it('leaves a warning notice when global sign-out fails after auth-js cleared this device', async () => {
    // auth-js 2.110: a non-401/403/404 error from /logout removes the local
    // session and emits SIGNED_OUT BEFORE returning { error }.
    signOutMock.mockImplementationOnce(async () => {
      emit('SIGNED_OUT', null);
      return { error: { name: 'AuthApiError', status: 500, message: 'boom' } };
    });
    const onGlobalError = vi.fn();
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <Probe onGlobalError={onGlobalError} />
      </AuthProvider>,
    );
    expect(await screen.findByText('signed in as user-1')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Global sign out' }));

    await waitFor(() => expect(onGlobalError).toHaveBeenCalledTimes(1));
    // Resolves (the device IS signed out); the warning travels to /login.
    expect(onGlobalError).toHaveBeenCalledWith(null);
    expect(screen.getByText('signed out')).toBeInTheDocument();
    const notice = consumePostLogoutNotice();
    expect(notice?.tone).toBe('warning');
    expect(notice?.text).toMatch(/this device is signed out/i);
    expect(notice?.text).toMatch(/other devices could not be signed out/i);
    expect(notice?.text).toMatch(/log out everywhere again/i);
  });

  it('rejects without a post-logout notice when global sign-out fails and the session is still here', async () => {
    signOutMock.mockResolvedValueOnce({
      error: { name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' },
    });
    const onGlobalError = vi.fn();
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <Probe onGlobalError={onGlobalError} />
      </AuthProvider>,
    );
    expect(await screen.findByText('signed in as user-1')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Global sign out' }));

    await waitFor(() => expect(onGlobalError).toHaveBeenCalledTimes(1));
    const error = onGlobalError.mock.calls[0][0] as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/could not log out other devices/i);
    expect(consumePostLogoutNotice()).toBeNull();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from '~/context/AuthContext';
import Settings from '~/pages/Settings';
import Login from '~/pages/Login';
import { consumePostLogoutNotice } from '~/lib/account-device-data';

// Real AuthProvider + a guard that mirrors App's AuthGuard redirect, so this
// exercises what actually happens when auth-js clears the session mid-call.

const { signOutMock, authListeners } = vi.hoisted(() => ({
  signOutMock: vi.fn(),
  authListeners: [] as Array<(event: string, session: unknown) => void>,
}));

vi.mock('~/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      getSession: () =>
        Promise.resolve({
          data: { session: { access_token: 't', user: { id: 'user-1', email: 'u1@example.com' } } },
        }),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authListeners.push(cb);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signOut: (...args: unknown[]) => signOutMock(...args),
    },
  },
}));

vi.mock('~/lib/db', () => ({
  getProfile: () => Promise.resolve(null),
  getPreferredUnits: () => Promise.resolve('us'),
  savePreferredUnits: vi.fn(),
  upsertProfile: vi.fn(),
}));

vi.mock('~/lib/plan-repo', () => ({
  deleteOwnAccount: vi.fn(),
}));

function Guard() {
  const { user, loading } = useAuth();
  if (loading) return <p>Loading</p>;
  if (!user) return <Navigate to="/login" replace />;
  return <Outlet />;
}

function renderApp() {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Guard />}>
            <Route path="/settings" element={<Settings />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  authListeners.length = 0;
  localStorage.clear();
  consumePostLogoutNotice();
});

describe('Log out everywhere failure', () => {
  it('shows a warning on /login when other devices could not be signed out', async () => {
    // auth-js clears this device and emits SIGNED_OUT, then returns { error }.
    signOutMock.mockImplementationOnce(async () => {
      for (const listener of authListeners) listener('SIGNED_OUT', null);
      return { error: { name: 'AuthApiError', status: 500, message: 'Internal Server Error' } };
    });
    const user = userEvent.setup();
    renderApp();

    await user.click(await screen.findByRole('button', { name: /log out everywhere/i }));

    expect(await screen.findByRole('button', { name: /^sign in$/i })).toBeInTheDocument();
    const notice = await screen.findByText(/this device is signed out/i);
    expect(notice).toHaveTextContent(/other devices could not be signed out/i);
    expect(notice).toHaveTextContent(/log out everywhere again/i);
    expect(notice.className).toMatch(/amber/);
    expect(signOutMock).toHaveBeenCalledExactlyOnceWith({ scope: 'global' });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider, useAuth } from '~/context/AuthContext';

const signOutMock = vi.fn();

vi.mock('~/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => Promise.resolve({ data: { session: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      signOut: (...args: unknown[]) => signOutMock(...args),
    },
  },
}));

function Probe() {
  const { signOut } = useAuth();
  return (
    <div>
      <button type="button" onClick={() => void signOut()}>
        Default sign out
      </button>
      <button type="button" onClick={() => void signOut('local')}>
        Local sign out
      </button>
      <button type="button" onClick={() => void signOut('global').catch(() => {})}>
        Global sign out
      </button>
    </div>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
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
  });
});

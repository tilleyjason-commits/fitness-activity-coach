import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '~/context/AuthContext';

type Listener = (event: string, session: unknown) => void;

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  verifyOtp: vi.fn(),
  resend: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('~/lib/supabase', () => ({ supabase: { auth: api } }));

const SESSION = { access_token: 'token', user: { id: 'user-1' } };
let emit: Listener = () => {};

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

async function renderAuth() {
  const view = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  return view.result;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getSession.mockResolvedValue({ data: { session: null }, error: null });
  api.onAuthStateChange.mockImplementation((listener: Listener) => {
    emit = listener;
    return { data: { subscription: { unsubscribe: vi.fn() } } };
  });
});

describe('sign-up with an emailed code', () => {
  it('says a code is needed when Supabase returns no session', async () => {
    api.signUp.mockResolvedValue({ data: { user: { id: 'user-1' }, session: null }, error: null });
    const auth = await renderAuth();
    await expect(auth.current.signUp(' new@example.com ', 'long-enough')).resolves.toEqual({
      error: null,
      needsConfirmation: true,
    });
    expect(api.signUp).toHaveBeenCalledWith({ email: 'new@example.com', password: 'long-enough' });
  });

  it('needs no code when Supabase signs the account in at once', async () => {
    api.signUp.mockResolvedValue({ data: { user: SESSION.user, session: SESSION }, error: null });
    const auth = await renderAuth();
    await expect(auth.current.signUp('new@example.com', 'long-enough')).resolves.toEqual({
      error: null,
      needsConfirmation: false,
    });
  });

  it('reports a refused sign-up and asks for no code', async () => {
    api.signUp.mockResolvedValue({ data: { user: null, session: null }, error: { message: 'Signups not allowed' } });
    const auth = await renderAuth();
    await expect(auth.current.signUp('new@example.com', 'long-enough')).resolves.toEqual({
      error: 'Signups not allowed',
      needsConfirmation: false,
    });
  });

  it('verifies the code as a sign-up code', async () => {
    api.verifyOtp.mockResolvedValue({ data: { session: SESSION }, error: null });
    const auth = await renderAuth();
    await expect(auth.current.verifySignupCode(' new@example.com ', '12345678')).resolves.toBeNull();
    expect(api.verifyOtp).toHaveBeenCalledWith({ email: 'new@example.com', token: '12345678', type: 'signup' });
  });

  it('resends the sign-up code', async () => {
    api.resend.mockResolvedValue({ data: {}, error: null });
    const auth = await renderAuth();
    await expect(auth.current.resendSignupCode(' new@example.com ')).resolves.toBeNull();
    expect(api.resend).toHaveBeenCalledWith({ type: 'signup', email: 'new@example.com' });
  });
});

describe('password reset with an emailed code', () => {
  it('verifies the code as a recovery code and asks for a new password', async () => {
    // auth-js emits this before verifyOtp returns.
    api.verifyOtp.mockImplementation(async () => {
      emit('PASSWORD_RECOVERY', SESSION);
      return { data: { session: SESSION }, error: null };
    });
    const auth = await renderAuth();
    await act(async () => {
      await expect(auth.current.verifyRecoveryCode(' me@example.com ', '87654321')).resolves.toBeNull();
    });
    expect(api.verifyOtp).toHaveBeenCalledWith({ email: 'me@example.com', token: '87654321', type: 'recovery' });
    expect(auth.current.user?.id).toBe('user-1');
    expect(auth.current.passwordRecovery).toBe(true);
  });

  it.each(['verifySignupCode', 'verifyRecoveryCode'] as const)('explains a refused code (%s)', async (verify) => {
    api.verifyOtp.mockResolvedValue({
      data: { session: null },
      error: { code: 'otp_expired', message: 'Token has expired or is invalid' },
    });
    const auth = await renderAuth();
    await expect(auth.current[verify]('me@example.com', '00000000')).resolves.toMatch(/wrong or has expired/i);
    expect(auth.current.passwordRecovery).toBe(false);
  });

  it('passes on any other verification error', async () => {
    api.verifyOtp.mockResolvedValue({
      data: { session: null },
      error: { code: 'over_request_rate_limit', message: 'Request rate limit reached' },
    });
    const auth = await renderAuth();
    await expect(auth.current.verifyRecoveryCode('me@example.com', '00000000')).resolves.toBe('Request rate limit reached');
  });
});

describe('leaving a password reset unfinished', () => {
  it('signing out drops the reset, so the next sign-in opens the app', async () => {
    const auth = await renderAuth();
    act(() => emit('PASSWORD_RECOVERY', SESSION));
    expect(auth.current.passwordRecovery).toBe(true);
    act(() => emit('SIGNED_OUT', null));
    expect(auth.current.passwordRecovery).toBe(false);
  });

  it('refocusing the tab during a reset keeps it', async () => {
    const auth = await renderAuth();
    act(() => emit('PASSWORD_RECOVERY', SESSION));
    // auth-js repeats SIGNED_IN whenever the tab regains focus.
    act(() => emit('SIGNED_IN', SESSION));
    expect(auth.current.passwordRecovery).toBe(true);
  });
});

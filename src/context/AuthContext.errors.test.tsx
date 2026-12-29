import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '~/context/AuthContext';

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  verifyOtp: vi.fn(),
  resend: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('~/lib/supabase', () => ({ supabase: { auth: api } }));

type Auth = ReturnType<typeof useAuth>;

const SENDS_EMAIL: [string, keyof typeof api, (auth: Auth) => Promise<string | null>][] = [
  ['reset', 'resetPasswordForEmail', (auth) => auth.resetPassword('me@example.com')],
  ['new sign-up code', 'resend', (auth) => auth.resendSignupCode('me@example.com')],
];
const SIGN_UP: (typeof SENDS_EMAIL)[number] = [
  'sign-up',
  'signUp',
  async (auth) => (await auth.signUp('me@example.com', 'long-enough')).error,
];
const SENDS_NONE: typeof SENDS_EMAIL = [
  ['sign-in', 'signInWithPassword', (auth) => auth.signIn('me@example.com', 'long-enough')],
  ['sign-up code', 'verifyOtp', (auth) => auth.verifySignupCode('me@example.com', '12345678')],
  ['reset code', 'verifyOtp', (auth) => auth.verifyRecoveryCode('me@example.com', '12345678')],
  ['new password', 'updateUser', (auth) => auth.updatePassword('long-enough')],
];

async function attempt([, method, call]: (typeof SENDS_EMAIL)[number], error: Error) {
  api[method].mockResolvedValue({ data: { user: null, session: null }, error });
  const { result } = renderHook(() => useAuth(), {
    wrapper: ({ children }: { children: ReactNode }) => <AuthProvider>{children}</AuthProvider>,
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  return call(result.current);
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getSession.mockResolvedValue({ data: { session: null }, error: null });
  api.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
});

describe('sign-in errors in plain words', () => {
  // auth-js reports every 5xx answer with the text "{}".
  it.each(SENDS_EMAIL)('%s: says the email was not sent when the server fails', async (...action) => {
    await expect(attempt(action, new AuthRetryableFetchError('{}', 500))).resolves.toMatch(/couldn't send the email/i);
  });

  it('sign-up: says no account was created, not that only the email failed', async () => {
    const text = await attempt(SIGN_UP, new AuthRetryableFetchError('{}', 500));
    expect(text).toMatch(/couldn't create your account/i);
    expect(text).not.toMatch(/email/i);
  });

  it.each(SENDS_NONE)('%s: blames the server, not an email, when the server fails', async (...action) => {
    const text = await attempt(action, new AuthRetryableFetchError('{}', 503));
    expect(text).toMatch(/something went wrong on the server/i);
    expect(text).not.toMatch(/email/i);
  });

  it.each([...SENDS_EMAIL, SIGN_UP, ...SENDS_NONE])('%s: points to the connection when nothing answers', async (...action) => {
    const text = await attempt(action, new AuthRetryableFetchError('Failed to fetch', 0));
    expect(text).toMatch(/check your connection/i);
    expect(text).not.toMatch(/failed to fetch/i);
  });

  it.each([...SENDS_EMAIL, SIGN_UP, ...SENDS_NONE])('%s: keeps the answer when the request is refused', async (...action) => {
    const refusal = new AuthApiError('Email not confirmed', 400, 'email_not_confirmed');
    await expect(attempt(action, refusal)).resolves.toBe('Email not confirmed');
  });
});

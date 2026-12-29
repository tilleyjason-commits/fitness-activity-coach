import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { Logo } from '~/components/Logo';
import {
  clearPostLogoutNotice,
  peekPostLogoutNotice,
  subscribePostLogoutNotice,
  type PostLogoutNotice,
} from '~/lib/account-device-data';
import { APPROVALS_PATH } from '~/lib/access';
import { isSupabaseConfigured } from '~/lib/supabase';

type Mode = 'signin' | 'signup' | 'signup-code' | 'forgot' | 'reset-code';

const SIGNUP_MIN_PASSWORD_LENGTH = 8;
/** Matches mailer_otp_length in the Supabase Auth settings. */
const CODE_PATTERN = /^\d{8}$/;
const LINK_BUTTON =
  'text-center text-sm font-medium text-emerald-600 hover:underline disabled:opacity-50 dark:text-emerald-400';

const SUBMIT_LABEL: Record<Mode, string> = {
  signin: 'Sign in',
  signup: 'Create account',
  'signup-code': 'Confirm account',
  forgot: 'Send reset code',
  'reset-code': 'Continue',
};

/**
 * Shows the one-shot post-logout notice. Reads it without side effects during
 * render (StrictMode renders twice) and clears the handoff in an effect. It
 * subscribes because the notice can be set after /login mounted: auth-js emits
 * SIGNED_OUT before a failed global sign-out returns.
 */
function usePostLogoutNotice(): PostLogoutNotice | null {
  const pending = useSyncExternalStore(subscribePostLogoutNotice, peekPostLogoutNotice, peekPostLogoutNotice);
  const [shown, setShown] = useState<PostLogoutNotice | null>(pending);
  useEffect(() => {
    if (!pending) return;
    setShown(pending);
    clearPostLogoutNotice(pending);
  }, [pending]);
  return pending ?? shown;
}

export default function Login() {
  const {
    user,
    loading,
    passwordRecovery,
    signIn,
    signUp,
    verifySignupCode,
    resendSignupCode,
    resetPassword,
    verifyRecoveryCode,
  } = useAuth();
  const { state } = useLocation();
  // Set by AuthGuard for the link in the approval email.
  const home = (state as { returnTo?: unknown } | null)?.returnTo === APPROVALS_PATH ? APPROVALS_PATH : '/';
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const postLogout = usePostLogoutNotice();
  // Every control is off while a request runs, so its reply always belongs to
  // the step and the address on screen.
  const [pending, setPending] = useState<'submit' | 'resend' | null>(null);
  const busy = pending !== null;

  // This redirect runs after App's RecoveryRedirect, so it has to agree with it.
  if (!loading && user) return <Navigate to={passwordRecovery ? '/reset-password' : home} replace />;

  const asksPassword = mode === 'signin' || mode === 'signup';
  const asksCode = mode === 'signup-code' || mode === 'reset-code';
  const unconfirmed = mode === 'signin' && /email not confirmed/i.test(error ?? '');

  function show(next: Mode, message: string | null = null) {
    setMode(next);
    setCode('');
    setError(null);
    setNotice(message);
  }

  /** Runs one request; `act` returns an error message or null. */
  async function run(kind: 'submit' | 'resend', act: () => Promise<string | null>) {
    setPending(kind);
    try {
      setError(await act());
    } finally {
      setPending(null);
    }
  }

  async function submit(): Promise<string | null> {
    if (mode === 'signin') return signIn(email, password);
    if (mode === 'signup') {
      const result = await signUp(email, password);
      // Supabase answers a taken address the same way, and sends it no email.
      if (result.needsConfirmation) {
        show(
          'signup-code',
          'If this email is new here, an 8-digit code is on its way. You may already have an account with this email: if nothing arrives, go back and sign in.',
        );
      }
      return result.error;
    }
    if (mode === 'forgot') {
      const message = await resetPassword(email);
      // Same wording whether or not the address has an account.
      if (!message) show('reset-code', 'If an account exists for that email, an 8-digit code is on its way.');
      return message;
    }
    const digits = code.replace(/[\s-]/g, '');
    return mode === 'signup-code' ? verifySignupCode(email, digits) : verifyRecoveryCode(email, digits);
  }

  async function resend(): Promise<string | null> {
    const signup = mode === 'signup-code';
    const message = signup ? await resendSignupCode(email) : await resetPassword(email);
    if (!message) {
      // The new email makes any code typed so far useless.
      setCode('');
      setNotice(
        `If ${signup ? 'this account still needs confirming' : 'an account exists for that email'}, a new code is on its way. Older codes no longer work.`,
      );
    }
    return message;
  }

  function invalidInput(): string | null {
    if (!email.trim()) return 'Enter your email address.';
    if (mode === 'signin' && !password) return 'Enter your password.';
    if (mode === 'signup' && password.length < SIGNUP_MIN_PASSWORD_LENGTH) {
      return `Password must be at least ${SIGNUP_MIN_PASSWORD_LENGTH} characters.`;
    }
    if (asksCode && !CODE_PATTERN.test(code.replace(/[\s-]/g, ''))) return 'Enter the 8-digit code from the email.';
    return null;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setNotice(null);
    const invalid = invalidInput();
    setError(invalid);
    if (!invalid) await run('submit', submit);
  }

  async function handleResend() {
    setNotice(null);
    const invalid = email.trim() ? null : 'Enter your email address.';
    setError(invalid);
    if (!invalid) await run('resend', resend);
  }

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10">
      <div className="mb-8 flex flex-col items-center gap-3 text-center">
        <Logo size={64} />
        <div>
          <h1 className="text-display font-bold">Fitness Activity Coach</h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Daily logging, evidence-based coaching.
          </p>
        </div>
      </div>

      {postLogout && (
        <div
          role="status"
          className={`card mb-4 border-l-4 text-sm ${
            postLogout.tone === 'warning'
              ? 'border-l-amber-500 text-amber-800 dark:text-amber-200'
              : 'border-l-emerald-500 text-slate-700 dark:text-slate-200'
          }`}
        >
          {postLogout.text}
        </div>
      )}

      {!isSupabaseConfigured && (
        <div className="card mb-4 flex items-start gap-3 border-l-4 border-l-amber-500">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" aria-hidden />
          <p className="text-sm text-slate-700 dark:text-slate-200">
            Supabase is not configured. Copy <code>.env.example</code> to <code>.env.local</code> and
            set <code>VITE_SUPABASE_URL</code> / <code>VITE_SUPABASE_ANON_KEY</code>, then restart the
            dev server.
          </p>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="card space-y-4">
        <div>
          <label htmlFor="email" className="label">
            Email
          </label>
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            disabled={busy}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="field"
            placeholder="you@example.com"
          />
        </div>
        {asksPassword && (
          <div>
            <label htmlFor="password" className="label">
              Password
            </label>
            <input
              id="password"
              type="password"
              required
              minLength={mode === 'signup' ? SIGNUP_MIN_PASSWORD_LENGTH : undefined}
              aria-describedby={mode === 'signup' ? 'signup-password-hint' : undefined}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              disabled={busy}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="field"
              placeholder="••••••••"
            />
            {mode === 'signup' && (
              <p id="signup-password-hint" className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                At least {SIGNUP_MIN_PASSWORD_LENGTH} characters
              </p>
            )}
          </div>
        )}
        {asksCode && (
          <div>
            <label htmlFor="email-code" className="label">
              Code from the email
            </label>
            <input
              id="email-code"
              type="text"
              inputMode="numeric"
              required
              autoComplete="one-time-code"
              disabled={busy}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="field tracking-widest"
              placeholder="8 digits"
            />
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {unconfirmed && (
          <button
            type="button"
            disabled={busy}
            onClick={() => show('signup-code', 'Enter the code from your sign-up email, or send a new one.')}
            className={LINK_BUTTON}
          >
            Enter your code
          </button>
        )}
        {notice && (
          <p role="status" className="text-sm text-emerald-600 dark:text-emerald-400">
            {notice}
          </p>
        )}

        <button type="submit" disabled={busy} className="btn-primary">
          {pending === 'submit' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {SUBMIT_LABEL[mode]}
        </button>
      </form>

      {asksCode && (
        <button type="button" disabled={busy} onClick={() => void handleResend()} className={`mt-4 ${LINK_BUTTON}`}>
          {pending === 'resend' ? 'Sending…' : 'Send a new code'}
        </button>
      )}

      {mode === 'signin' && (
        <button type="button" disabled={busy} onClick={() => show('forgot')} className={`mt-4 ${LINK_BUTTON}`}>
          Forgot your password?
        </button>
      )}

      {/* A phone may reload the app while the user reads the email. */}
      {(mode === 'signup' || mode === 'forgot') && (
        <button
          type="button"
          disabled={busy}
          onClick={() => show(mode === 'signup' ? 'signup-code' : 'reset-code')}
          className={`mt-4 ${LINK_BUTTON}`}
        >
          I already have a code
        </button>
      )}

      <button
        type="button"
        disabled={busy}
        onClick={() => show(mode === 'signin' ? 'signup' : 'signin')}
        className={`mt-4 ${LINK_BUTTON}`}
      >
        {mode === 'signin'
          ? 'New here? Create an account'
          : mode === 'signup'
            ? 'Already have an account? Sign in'
            : 'Back to sign in'}
      </button>
    </div>
  );
}

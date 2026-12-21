import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Navigate } from 'react-router-dom';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { Logo } from '~/components/Logo';
import {
  clearPostLogoutNotice,
  peekPostLogoutNotice,
  subscribePostLogoutNotice,
  type PostLogoutNotice,
} from '~/lib/account-device-data';
import { isSupabaseConfigured } from '~/lib/supabase';

type Mode = 'signin' | 'signup' | 'forgot';

const SIGNUP_MIN_PASSWORD_LENGTH = 8;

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
  const { user, loading, signIn, signUp, resetPassword } = useAuth();
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const postLogout = usePostLogoutNotice();
  const [submitting, setSubmitting] = useState(false);

  if (!loading && user) return <Navigate to="/" replace />;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!email.trim()) {
      setError('Enter your email address.');
      return;
    }
    if (mode === 'signin' && !password) {
      setError('Enter your password.');
      return;
    }
    if (mode === 'signup' && password.length < SIGNUP_MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${SIGNUP_MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    setSubmitting(true);
    try {
      if (mode === 'forgot') {
        const message = await resetPassword(email);
        if (message) {
          setError(message);
        } else {
          // Same wording whether or not the address has an account.
          setNotice('If an account exists for that email, a reset link is on its way.');
        }
      } else if (mode === 'signin') {
        const message = await signIn(email, password);
        if (message) setError(message);
      } else {
        const message = await signUp(email, password);
        if (message) {
          setError(message);
        } else {
          setNotice('Account created. Check your email for a confirmation link, then sign in.');
          setMode('signin');
        }
      }
    } finally {
      setSubmitting(false);
    }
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
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="field"
            placeholder="you@example.com"
          />
        </div>
        {mode !== 'forgot' && (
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

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {notice && <p className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>}

        <button type="submit" disabled={submitting} className="btn-primary">
          {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Send reset link'}
        </button>
      </form>

      {mode === 'signin' && (
        <button
          type="button"
          onClick={() => {
            setMode('forgot');
            setError(null);
            setNotice(null);
          }}
          className="mt-4 text-center text-sm font-medium text-emerald-600 hover:underline dark:text-emerald-400"
        >
          Forgot your password?
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          setMode(mode === 'signup' || mode === 'forgot' ? 'signin' : 'signup');
          setError(null);
          setNotice(null);
        }}
        className="mt-4 text-center text-sm font-medium text-emerald-600 hover:underline dark:text-emerald-400"
      >
        {mode === 'signin' ? 'New here? Create an account' : mode === 'signup' ? 'Already have an account? Sign in' : 'Back to sign in'}
      </button>
    </div>
  );
}

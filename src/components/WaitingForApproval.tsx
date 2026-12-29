import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { Logo } from '~/components/Logo';
import { requestApproval, type AccessStatus } from '~/lib/access';
import { logTechnicalError } from '~/lib/user-errors';

interface WaitingForApprovalProps {
  status: Exclude<AccessStatus, 'approved'>;
  /** Looks the status up again; resolves when the answer is in. */
  onCheckAgain: () => Promise<void>;
}

/** Shown instead of the app while the database refuses this account's data. */
export function WaitingForApproval({ status, onCheckAgain }: WaitingForApprovalProps) {
  const { user, signOut } = useAuth();
  const [busy, setBusy] = useState<'check' | 'signout' | null>(null);
  // The status a check confirmed. A check that changed it has nothing to add to the new screen.
  const [confirmed, setConfirmed] = useState<typeof status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const userId = user?.id;
  const waiting = status === 'pending';

  // The server sends the email once however often this runs. A failure is only
  // logged: the request is on the administrator's list either way.
  useEffect(() => {
    if (!userId || !waiting) return;
    requestApproval().catch((e: unknown) => logTechnicalError('request-approval', e));
  }, [userId, waiting]);

  async function run(kind: 'check' | 'signout', act: () => Promise<void>, failure: string) {
    setBusy(kind);
    setError(null);
    setConfirmed(null);
    try {
      await act();
      if (kind === 'check') setConfirmed(status);
    } catch (e) {
      logTechnicalError('waiting-for-approval', e);
      setError(failure);
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <Logo size={64} />
      <h1 className="text-display-sm font-bold">{waiting ? 'Waiting for approval' : 'No access'}</h1>
      <p className="text-sm text-slate-700 dark:text-slate-200">
        {waiting
          ? 'Your account is ready, but the owner of this app has to approve it first. You will get an email when that happens.'
          : 'The owner of this app has not given this account access. Contact them if you think that is a mistake.'}
      </p>
      {user?.email && (
        <p className="break-words text-sm text-slate-500 [overflow-wrap:anywhere] dark:text-slate-400">
          Signed in as {user.email}
        </p>
      )}
      <p role="status" className="min-h-5 text-sm text-slate-500 dark:text-slate-400">
        {confirmed === status ? (waiting ? 'Not approved yet.' : 'Nothing has changed.') : ''}
      </p>
      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <button
        type="button"
        className="btn-primary"
        disabled={busy !== null}
        onClick={() => void run('check', onCheckAgain, 'Could not check right now. Check your connection and try again.')}
      >
        {busy === 'check' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        Check again
      </button>
      <button
        type="button"
        className="min-h-11 text-sm font-medium text-emerald-600 hover:underline disabled:opacity-50 dark:text-emerald-400"
        disabled={busy !== null}
        onClick={() => void run('signout', () => signOut('local'), 'Could not log out right now. Try again.')}
      >
        Log out
      </button>
    </main>
  );
}

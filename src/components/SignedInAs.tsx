import { useState } from 'react';
import { useAuth } from '~/context/AuthContext';
import { logTechnicalError } from '~/lib/user-errors';

/** Says which account is open and offers a way out, on screens without the menu. */
export function SignedInAs({ disabled = false }: { disabled?: boolean }) {
  const { user, signOut } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function logOut() {
    setBusy(true);
    setError(null);
    try {
      await signOut('local');
    } catch (e) {
      logTechnicalError('signed-in-as', e);
      setError('Could not log out right now. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="text-center text-sm">
      {user?.email && (
        <p className="break-words text-slate-500 [overflow-wrap:anywhere] dark:text-slate-400">
          Signed in as {user.email}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-1 text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <button
        type="button"
        className="min-h-11 px-3 font-medium text-emerald-600 hover:underline disabled:opacity-50 dark:text-emerald-400"
        disabled={disabled || busy}
        onClick={() => void logOut()}
      >
        Log out
      </button>
    </div>
  );
}

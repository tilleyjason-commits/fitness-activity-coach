import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { Loader2 } from 'lucide-react';
import { ConfirmInline, useInlineConfirm } from '~/components/ConfirmInline';
import { PageHeader } from '~/components/PageHeader';
import { SignedInAs } from '~/components/SignedInAs';
import {
  AdminContext,
  announceApproval,
  listAccountAccess,
  setAccountAccess,
  type AccountAccess,
} from '~/lib/access';
import { friendlyErrorMessage, logTechnicalError } from '~/lib/user-errors';

type Decision = 'approved' | 'declined';

const SECONDARY =
  'min-h-11 flex-1 rounded-xl border border-slate-300 px-3 text-sm font-semibold text-slate-700 disabled:opacity-50 dark:border-slate-600 dark:text-slate-200';
const PRIMARY =
  'flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-700 px-3 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:opacity-50';

interface RowProps {
  account: AccountAccess;
  /** A decision is running somewhere on the page. */
  busy: boolean;
  /** Resolves to true when the decision was saved. */
  onDecide: (account: AccountAccess, decision: Decision) => Promise<boolean>;
}

function AccountRow({ account, busy, onDecide }: RowProps) {
  const lockOut = useInlineConfirm();
  const [running, setRunning] = useState(false);
  const { email, status, isAdmin, confirmed } = account;
  const removing = status === 'approved';

  async function decide(decision: Decision) {
    setRunning(true);
    const saved = await onDecide(account, decision);
    setRunning(false);
    if (saved) lockOut.dismiss();
    else if (lockOut.open) lockOut.cancel();
  }

  return (
    <li className="card">
      <p className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{email}</p>
      <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
        Signed up {format(parseISO(account.createdAt), 'MMM d, yyyy')}
        {isAdmin && ' · Administrator'}
        {!confirmed && ' · Email not confirmed yet'}
      </p>
      {lockOut.open ? (
        <ConfirmInline
          title={removing ? `Remove access for ${email}?` : `Decline ${email}?`}
          description={
            removing
              ? 'They are locked out straight away. Their data is kept, and you can give access back later.'
              : 'They stay locked out. You can still approve them later.'
          }
          confirmLabel={removing ? 'Remove access' : 'Decline'}
          onConfirm={() => void decide('declined')}
          onCancel={lockOut.cancel}
          busy={busy}
        />
      ) : (
        !isAdmin && (
          <div className="flex gap-2">
            {status !== 'approved' && (
              <button
                type="button"
                className={PRIMARY}
                disabled={busy || !confirmed}
                aria-label={`Approve ${email}`}
                onClick={() => void decide('approved')}
              >
                {running && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                Approve
              </button>
            )}
            {status !== 'declined' && (
              <button
                ref={lockOut.triggerRef}
                type="button"
                className={SECONDARY}
                disabled={busy}
                aria-label={removing ? `Remove access for ${email}` : `Decline ${email}`}
                onClick={lockOut.show}
              >
                {removing ? 'Remove access' : 'Decline'}
              </button>
            )}
          </div>
        )
      )}
    </li>
  );
}

const GROUPS = [
  { status: 'pending', title: 'Waiting', empty: 'Nobody is waiting.' },
  { status: 'approved', title: 'Can use the app', empty: null },
  { status: 'declined', title: 'No access', empty: null },
] as const;

/** Administrators approve, decline and remove accounts here. The database checks the role again. */
export default function Approvals() {
  const isAdmin = useContext(AdminContext);
  const [accounts, setAccounts] = useState<AccountAccess[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the newest read may publish: an older one can predate a decision.
  const readRef = useRef(0);

  const load = useCallback(async () => {
    const read = ++readRef.current;
    setLoadError(null);
    try {
      const rows = await listAccountAccess();
      if (read === readRef.current) setAccounts(rows);
    } catch (e) {
      if (read !== readRef.current) return;
      logTechnicalError('approvals-load', e);
      setLoadError(friendlyErrorMessage(e, 'load'));
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void load();
    return () => {
      readRef.current += 1;
    };
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <div>
        <PageHeader title="Approvals" subtitle="Who can use this app" backTo="/settings" />
        <div className="card space-y-3">
          {isAdmin === null ? (
            <>
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                We could not check whether this account can approve people. Check your connection and try again.
              </p>
              <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
                Try again
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-slate-700 dark:text-slate-200">
                This account cannot approve people. Log out and sign in with an administrator account to come back to
                this page.
              </p>
              <SignedInAs />
            </>
          )}
        </div>
      </div>
    );
  }

  async function decide(account: AccountAccess, decision: Decision): Promise<boolean> {
    const { userId, email } = account;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      await setAccountAccess(userId, decision);
    } catch (e) {
      logTechnicalError('approvals-save', e);
      setError(`${email} was not changed. ${friendlyErrorMessage(e, 'save')}`);
      setBusy(false);
      return false;
    }
    readRef.current += 1;
    setAccounts((rows) => rows?.map((row) => (row.userId === userId ? { ...row, status: decision } : row)) ?? rows);
    if (decision === 'declined') {
      setNotice(`${email} cannot use the app.`);
    } else {
      try {
        const sent = await announceApproval(userId);
        setNotice(sent ? `${email} is approved and has been emailed.` : `${email} is approved.`);
      } catch (e) {
        logTechnicalError('approvals-email', e);
        setNotice(`${email} is approved, but the email to them could not be sent. Let them know yourself.`);
      }
    }
    setBusy(false);
    return true;
  }

  return (
    <div>
      <PageHeader title="Approvals" subtitle="Who can use this app" backTo="/settings" />
      <p role="status" className={`text-sm text-slate-700 dark:text-slate-200 ${notice ? 'mb-4' : ''}`}>
        {notice}
      </p>
      {error && (
        <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {loadError ? (
        <div className="card">
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {loadError}
          </p>
          <button type="button" className="btn-primary" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : accounts === null ? (
        <Loader2 className="mx-auto h-8 w-8 animate-spin text-emerald-500" aria-label="Loading" />
      ) : (
        GROUPS.map(({ status, title, empty }) => {
          const rows = accounts.filter((account) => account.status === status);
          if (rows.length === 0 && !empty) return null;
          return (
            <section key={status} className="mb-6" aria-label={title}>
              <h2 className="section-title">
                {title} ({rows.length})
              </h2>
              {rows.length === 0 ? (
                <p className="text-sm text-slate-500 dark:text-slate-400">{empty}</p>
              ) : (
                <ul className="space-y-2">
                  {rows.map((account) => (
                    <AccountRow key={account.userId} account={account} busy={busy} onDecide={decide} />
                  ))}
                </ul>
              )}
            </section>
          );
        })
      )}
    </div>
  );
}

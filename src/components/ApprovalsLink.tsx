import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, UserCheck } from 'lucide-react';
import { listAccountAccess, useIsAdmin } from '~/lib/access';
import { logTechnicalError } from '~/lib/user-errors';

/** Settings entry for administrators, with how many people wait (in case an email went missing). */
export function ApprovalsLink() {
  const isAdmin = useIsAdmin();
  const [waiting, setWaiting] = useState(0);

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    listAccountAccess()
      .then((rows) => {
        if (active) setWaiting(rows.filter((row) => row.status === 'pending' && row.confirmed).length);
      })
      .catch((e: unknown) => logTechnicalError('approvals-count', e));
    return () => {
      active = false;
    };
  }, [isAdmin]);

  if (!isAdmin) return null;
  return (
    <Link to="/settings/approvals" className="card mb-2 flex w-full items-center gap-3">
      <span className="shrink-0 text-slate-500 dark:text-slate-400">
        <UserCheck className="h-5 w-5" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">Approvals</span>
        <span className="block text-xs text-slate-500 dark:text-slate-400">
          {waiting > 0 ? `${waiting} waiting for your approval` : 'Choose who can use this app'}
        </span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
    </Link>
  );
}

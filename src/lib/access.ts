import { createContext, useContext } from 'react';
import { supabase } from './supabase';

/**
 * Who may use the app (migration 031). The database enforces it with row
 * policies; this module only reads the status so the app can explain it.
 */

export type AccessStatus = 'pending' | 'approved' | 'declined';

export interface MyAccess {
  status: AccessStatus;
  isAdmin: boolean;
}

export interface AccountAccess {
  userId: string;
  email: string;
  status: AccessStatus;
  isAdmin: boolean;
  /** False until the person has entered the code from their sign-up email. */
  confirmed: boolean;
  createdAt: string;
}

/** The page the approval email links to (supabase/functions/signup-approval). */
export const APPROVALS_PATH = '/settings/approvals';

/**
 * Set by AuthGuard; null when the lookup failed (offline). Pages rendered on
 * their own (tests) are not administrators.
 */
export const AdminContext = createContext<boolean | null>(false);
export const useIsAdmin = () => useContext(AdminContext) === true;

export async function getMyAccess(): Promise<MyAccess> {
  const { data, error } = await supabase.rpc('my_access');
  if (error) throw new Error(error.message);
  const row = data as { status?: AccessStatus; is_admin?: boolean } | null;
  if (!row?.status) throw new Error('Unexpected reply (my_access)');
  return { status: row.status, isAdmin: row.is_admin === true };
}

export async function listAccountAccess(): Promise<AccountAccess[]> {
  const { data, error } = await supabase.rpc('list_account_access');
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    userId: row.user_id as string,
    email: (row.email as string | null) ?? '(no email)',
    status: row.status as AccessStatus,
    isAdmin: row.is_admin === true,
    confirmed: row.confirmed === true,
    createdAt: row.created_at as string,
  }));
}

export async function setAccountAccess(userId: string, status: 'approved' | 'declined'): Promise<void> {
  const { error } = await supabase.rpc('set_account_access', { p_user_id: userId, p_status: status });
  if (error) throw new Error(error.message);
}

/** Emails the administrator that this account waits. The server sends it once. */
export async function requestApproval(): Promise<void> {
  const { error } = await supabase.functions.invoke('signup-approval', { body: { action: 'request' } });
  if (error) throw error;
}

/** Emails a person that they were approved, once per approval. False: it was already sent. */
export async function announceApproval(userId: string): Promise<boolean> {
  const { data, error } = await supabase.functions.invoke('signup-approval', {
    body: { action: 'approved', user_id: userId },
  });
  if (error) throw error;
  return (data as { sent?: boolean } | null)?.sent === true;
}

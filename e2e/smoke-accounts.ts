import type { SupabaseClient } from '@supabase/supabase-js';

export interface DisposableAccount {
  /** Prefix of its environment variables, used in messages. */
  name: string;
  email: string;
  password: string;
  expectedId: string | undefined;
  /** Expected id of the other test account; the two must differ. */
  otherId: string | undefined;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Signs in to a test account and returns its id, or throws. The smoke test
 * deletes workouts, logs and profile values, so nothing may be written before
 * this has confirmed that the credentials belong to the expected account.
 * Messages leave out ids and addresses, because CI logs are public.
 */
export async function signInDisposable(api: SupabaseClient, account: DisposableAccount): Promise<string> {
  const { name, email, password, expectedId, otherId } = account;
  if (!expectedId || !otherId || !UUID.test(expectedId) || !UUID.test(otherId)) {
    throw new Error(`${name}: set the expected user ids of both test accounts.`);
  }
  if (expectedId.toLowerCase() === otherId.toLowerCase()) {
    throw new Error(`${name}: the two test accounts must have different user ids.`);
  }
  const { data, error } = await api.auth.signInWithPassword({ email, password });
  if (error || !data.user) throw new Error(`${name}: sign-in failed: ${error?.message ?? 'no user returned'}`);
  if (data.user.id !== expectedId.toLowerCase()) {
    // Only this session: the default would sign the owner out on every device.
    await api.auth.signOut({ scope: 'local' });
    throw new Error(`${name}: signed in to an account that is not the expected test account. Nothing was changed.`);
  }
  return data.user.id;
}

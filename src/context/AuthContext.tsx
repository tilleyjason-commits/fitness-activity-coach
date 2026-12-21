import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { GLOBAL_SIGNOUT_PARTIAL_NOTICE, setPostLogoutNotice } from '~/lib/account-device-data';
import { stabilizeSession } from '~/lib/auth-session';
import {
  resolvePendingAccountDeletion,
  resolvePendingDeletionAfterFailedRefresh,
} from '~/lib/pending-account-deletion';
import { supabase } from '~/lib/supabase';

export type SignOutScope = 'local' | 'global';

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  loading: boolean;
  /** True when the first session lookup is taking unusually long (still loading, NOT signed out). */
  stalled: boolean;
  /** True after the user opened a password-recovery email link; they must set a new password. */
  passwordRecovery: boolean;
  /** Sends a reset email. Returns an error message on failure, null on success. */
  resetPassword: (email: string) => Promise<string | null>;
  /** Sets a new password for the current (recovery) session. Returns an error message or null. */
  updatePassword: (password: string) => Promise<string | null>;
  /** Returns an error message on failure, null on success. */
  signIn: (email: string, password: string) => Promise<string | null>;
  signUp: (email: string, password: string) => Promise<string | null>;
  /** Signs out this device by default (`local`), or all sessions when `global`. */
  signOut: (scope?: SignOutScope) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// supabase-js strips the recovery tokens from the URL right after it reads
// them, and the PASSWORD_RECOVERY event can fire before this provider has
// subscribed. Read the hash synchronously at load so neither race loses it.
const LOADED_FROM_RECOVERY_LINK =
  typeof window !== 'undefined' && /[#&]type=recovery(&|$)/.test(window.location.hash);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [stalled, setStalled] = useState(false);
  const [passwordRecovery, setPasswordRecovery] = useState(LOADED_FROM_RECOVERY_LINK);
  const sessionRef = useRef<Session | null>(null);

  useEffect(() => {
    let active = true;

    // If the first session lookup is slow (iOS Safari storage-lock hang), do NOT
    // pretend the user is signed out: that bounced valid sessions to /login.
    // Keep loading and flag it so the shell can offer retry / sign-in.
    const fallback = setTimeout(() => {
      if (active) {
        setStalled(true);
      }
    }, 3000);

    supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active) return;
        sessionRef.current = data.session;
        setSession(data.session);
        setLoading(false);
        setStalled(false);
        clearTimeout(fallback);
        // Finish an account deletion whose RPC response was lost last time.
        if (data.session) {
          void resolvePendingAccountDeletion(data.session.user.id)
            .then((outcome) => {
              if (outcome === 'cleared' || outcome === 'incomplete') {
                return supabase.auth.signOut({ scope: 'local' });
              }
              return undefined;
            })
            .catch(() => {});
        } else if (error) {
          resolvePendingDeletionAfterFailedRefresh(error);
        }
      })
      .catch(() => {
        // getSession rejected: there is no readable session, so this one is a
        // real "signed out" answer, not a slow one.
        if (active) {
          setLoading(false);
          setStalled(false);
          clearTimeout(fallback);
        }
      });

    const { data: subscription } = supabase.auth.onAuthStateChange((event, next) => {
      // Updated synchronously (auth-js awaits listeners) so signOut can tell
      // whether this device's session was cleared before the call returned.
      const previous = sessionRef.current;
      sessionRef.current = next;
      // A dead refresh token after a deletion whose response was lost lands
      // here. The previous access token can still ask whether the user exists.
      if (event === 'SIGNED_OUT' && previous?.user?.id) {
        void resolvePendingAccountDeletion(previous.user.id, previous.access_token).catch(() => {});
      }
      // The recovery link signs the user in with a one-time session. Flag it so
      // the app sends them to the new-password form instead of the dashboard.
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true);
      // TOKEN_REFRESHED after a mobile window switch must not replace the
      // session object: a new user identity remounts AuthGuard and wipes
      // in-memory workout state.
      setSession((previous) => stabilizeSession(previous, next));
      setLoading(false);
      setStalled(false);
      clearTimeout(fallback);
    });

    return () => {
      active = false;
      clearTimeout(fallback);
      subscription.subscription.unsubscribe();
    };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return error ? error.message : null;
  }, []);

  const signUp = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signUp({ email, password });
    return error ? error.message : null;
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    // Land back on the app root; the recovery event (not the URL) drives the UI,
    // which keeps this working under HashRouter.
    const redirectTo = `${window.location.origin}${import.meta.env.BASE_URL}`;
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
    return error ? error.message : null;
  }, []);

  const updatePassword = useCallback(async (password: string) => {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) return error.message;
    setPasswordRecovery(false);
    return null;
  }, []);

  const signOut = useCallback(async (scope: SignOutScope = 'local') => {
    // Offline queues are stored under a per-user key, so a different account
    // signing in next can never see or flush them. They are intentionally left
    // in place so the same user's unsynced saves are still there on next login.
    const result = await supabase.auth.signOut({ scope });
    if (scope === 'global' && result?.error) {
      // auth-js clears this device's session (emitting SIGNED_OUT) before it
      // returns most /logout errors, so AuthGuard has already left Settings.
      // Hand the failure to /login instead of throwing into an unmounted page.
      if (sessionRef.current === null) {
        setPostLogoutNotice(GLOBAL_SIGNOUT_PARTIAL_NOTICE, 'warning');
        return;
      }
      throw new Error('Could not log out other devices. Check your connection and try again.');
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user: session?.user ?? null,
      session,
      loading,
      stalled,
      passwordRecovery,
      resetPassword,
      updatePassword,
      signIn,
      signUp,
      signOut,
    }),
    [session, loading, stalled, passwordRecovery, resetPassword, updatePassword, signIn, signUp, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return context;
}

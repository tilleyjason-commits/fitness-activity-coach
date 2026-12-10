import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useAuth } from '~/context/AuthContext';
import { getProfile } from '~/lib/db';
import type { Profile } from '~/lib/types';

interface ProfileContextValue {
  profile: Profile | null;
  loaded: boolean;
  setProfile: (profile: Profile | null) => void;
  refreshProfile: () => Promise<Profile | null>;
}

const ProfileContext = createContext<ProfileContextValue | null>(null);

interface ProfileProviderProps {
  userId: string;
  initialProfile: Profile | null;
  children: ReactNode;
}

/**
 * Shares the authenticated user's profile across all guarded routes so pages
 * reuse the row AuthGuard already loaded instead of refetching on every nav.
 */
export function ProfileProvider({ userId, initialProfile, children }: ProfileProviderProps) {
  const [profile, setProfile] = useState<Profile | null>(initialProfile);

  useEffect(() => {
    setProfile(initialProfile);
  }, [initialProfile]);

  const refreshProfile = useCallback(async () => {
    try {
      const fresh = await getProfile(userId);
      setProfile(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [userId]);

  const value = useMemo<ProfileContextValue>(
    () => ({ profile, loaded: true, setProfile, refreshProfile }),
    [profile, refreshProfile],
  );

  return <ProfileContext.Provider value={value}>{children}</ProfileContext.Provider>;
}

/**
 * Reads the shared profile when mounted under ProfileProvider, or falls back to
 * a per-mount getProfile() lookup when a page is rendered standalone (tests).
 */
export function useProfile(): ProfileContextValue {
  const shared = useContext(ProfileContext);
  const { user } = useAuth();
  const userId = user?.id;

  const [localProfile, setLocalProfile] = useState<Profile | null>(null);
  const [localLoaded, setLocalLoaded] = useState(false);

  useEffect(() => {
    if (shared || !userId) return;
    let active = true;
    setLocalLoaded(false);
    getProfile(userId)
      .then((data) => {
        if (active) setLocalProfile(data);
      })
      .catch(() => {
        if (active) setLocalProfile(null);
      })
      .finally(() => {
        if (active) setLocalLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [shared, userId]);

  const refreshLocal = useCallback(async () => {
    if (!userId) return null;
    try {
      const fresh = await getProfile(userId);
      setLocalProfile(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [userId]);

  const fallback = useMemo<ProfileContextValue>(
    () => ({
      profile: localProfile,
      loaded: localLoaded,
      setProfile: setLocalProfile,
      refreshProfile: refreshLocal,
    }),
    [localProfile, localLoaded, refreshLocal],
  );

  return shared ?? fallback;
}

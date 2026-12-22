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
import { useAuth } from '~/context/AuthContext';
import { getProfile } from '~/lib/db';
import { subscribeToProfileSaves } from '~/lib/profile-sync';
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
  const [profile, storeProfile] = useState<Profile | null>(initialProfile);
  // Counts changes, so a slow read cannot replace a newer profile.
  const version = useRef(0);

  const setProfile = useCallback((next: Profile | null) => {
    version.current += 1;
    storeProfile(next);
  }, []);

  useEffect(() => {
    setProfile(initialProfile);
  }, [initialProfile, setProfile]);

  const refreshProfile = useCallback(async () => {
    version.current += 1;
    const started = version.current;
    try {
      const fresh = await getProfile(userId);
      if (version.current === started) storeProfile(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [userId]);

  useEffect(
    () => subscribeToProfileSaves(userId, () => void refreshProfile()),
    [userId, refreshProfile],
  );

  const value = useMemo<ProfileContextValue>(
    () => ({ profile, loaded: true, setProfile, refreshProfile }),
    [profile, setProfile, refreshProfile],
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

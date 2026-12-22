import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '~/context/AuthContext';
import { getSupplementLogs, setSupplementTaken } from '~/lib/db';
import {
  applyQueuedSupplementToggles,
  discardQueuedSupplementToggle,
  flushSupplementToggleQueue,
  getPendingSupplementToggles,
  hasPendingSupplementToggles,
  isRejectedSupplementToggle,
  runExclusiveSupplementToggle,
  saveSupplementToggleWithOfflineQueue,
  type QueuedSupplementToggle,
  type SupplementFlushOptions,
} from '~/lib/supplement-offline-queue';
import {
  REJECTED_CHANGE_MESSAGE,
  friendlyErrorMessage,
  isBrowserOffline,
  isDeviceStorageError,
  logTechnicalError,
} from '~/lib/user-errors';

export interface SupplementToggleError {
  /** The state the failed toggle was trying to reach — retry re-attempts it. */
  taken: boolean;
  message: string;
}

export interface SupplementPendingSync {
  /** Target state queued on this device awaiting sync. */
  taken: boolean;
  message: string;
  /** The server refused this toggle: offer Retry/Discard, never auto-retry. */
  rejected: boolean;
}

export interface UseSupplementDayResult {
  /** Supplement ids marked taken for the date (server rows overlaid with queued toggles). */
  takenIds: Set<string>;
  /** Supplement ids with a live save in flight. */
  savingIds: Set<string>;
  /** Per-item toggle failures that could not be queued, keyed by supplement id. */
  errors: Map<string, SupplementToggleError>;
  /** Per-item offline-queued toggles awaiting sync for this date, keyed by supplement id. */
  pendingIds: Map<string, SupplementPendingSync>;
  /** Non-null ("Saved") only when a flush synced this date with zero remaining pending items. */
  syncMessage: string | null;
  loading: boolean;
  error: string | null;
  /** Optimistic toggle through the offline-queued RPC. Resolves true only when synced to server. */
  toggle: (supplementId: string, taken: boolean) => Promise<boolean>;
  /** Trigger an explicit sync attempt for pending queued toggles. */
  retrySync: () => Promise<void>;
  /** Explicitly retry one toggle the server rejected (the only way it is retried). */
  retryItem: (supplementId: string) => Promise<void>;
  /** Drop one rejected toggle from the device and reload the real state. */
  discardItem: (supplementId: string) => Promise<void>;
  reload: () => Promise<void>;
}

function buildPendingMap(
  pending: readonly QueuedSupplementToggle[],
  date: string,
): Map<string, SupplementPendingSync> {
  const map = new Map<string, SupplementPendingSync>();
  for (const item of pending) {
    if (item.date !== date) continue;
    const rejected = isRejectedSupplementToggle(item);
    map.set(item.supplementId, {
      taken: item.taken,
      rejected,
      message: rejected
        ? REJECTED_CHANGE_MESSAGE
        : friendlyErrorMessage(item.lastError ?? 'offline', 'save-queued'),
    });
  }
  return map;
}

/**
 * Taken/untaken state for one date, saved through set_supplement_taken with
 * per-user offline queueing, optimistic UI, stale-read protection, and
 * automatic reconnect replay.
 */
export function useSupplementDay(date: string): UseSupplementDayResult {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const activeContext = useRef({ userId, date });
  activeContext.current = { userId, date };

  const serverTakenRef = useRef<Set<string>>(new Set());
  const readGenRef = useRef(0);
  const toggleGenRef = useRef<Map<string, number>>(new Map());
  const inFlightCountsRef = useRef<Map<string, number>>(new Map());
  const errorsRef = useRef<Map<string, SupplementToggleError>>(new Map());

  const [takenIds, setTakenIds] = useState<Set<string>>(new Set());
  const [savingIds, setSavingIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Map<string, SupplementToggleError>>(new Map());
  const [pendingIds, setPendingIds] = useState<Map<string, SupplementPendingSync>>(new Map());
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const publishErrors = useCallback((updater: (prev: Map<string, SupplementToggleError>) => Map<string, SupplementToggleError>) => {
    setErrors((prev) => {
      const next = updater(prev);
      errorsRef.current = next;
      return next;
    });
  }, []);

  const syncPendingStateForCurrent = useCallback((scopeUser: string, scopeDate: string) => {
    const pending = getPendingSupplementToggles(scopeUser);
    setPendingIds(buildPendingMap(pending, scopeDate));
    return pending;
  }, []);

  const reload = useCallback(async (silent = false) => {
    const gen = ++readGenRef.current;
    const requestedUserId = userId;
    const requestedDate = date;
    const isCurrentContext = () =>
      activeContext.current.userId === requestedUserId &&
      activeContext.current.date === requestedDate &&
      gen === readGenRef.current;

    if (!requestedUserId) {
      if (isCurrentContext()) {
        serverTakenRef.current = new Set();
        setTakenIds(new Set());
        setPendingIds(new Map());
        setLoading(false);
      }
      return;
    }

    if (!silent) setLoading(true);
    setError(null);
    const pendingBefore = getPendingSupplementToggles(requestedUserId);
    setPendingIds(buildPendingMap(pendingBefore, requestedDate));

    try {
      const rows = await getSupplementLogs(requestedUserId, requestedDate);
      if (!isCurrentContext()) return;
      const serverSet = new Set(rows.map((row) => row.supplement_id));
      serverTakenRef.current = serverSet;
      const pendingNow = getPendingSupplementToggles(requestedUserId);
      setPendingIds(buildPendingMap(pendingNow, requestedDate));
      setTakenIds(applyQueuedSupplementToggles(serverSet, pendingNow, requestedDate));
    } catch (e) {
      if (!isCurrentContext()) return;
      logTechnicalError('supplement-day-load', e);
      setError(friendlyErrorMessage(e, 'load'));
    } finally {
      if (
        activeContext.current.userId === requestedUserId &&
        activeContext.current.date === requestedDate &&
        gen === readGenRef.current
      ) {
        setLoading(false);
      }
    }
  }, [userId, date]);

  const flushPending = useCallback(
    async (force = false, options: SupplementFlushOptions = {}): Promise<void> => {
      const scopeUser = activeContext.current.userId;
      if (!scopeUser || !hasPendingSupplementToggles(scopeUser)) return;
      if (!force && isBrowserOffline()) return;

      const result = await flushSupplementToggleQueue(
        scopeUser,
        (id, d, taken) => setSupplementTaken(id, d, taken, scopeUser),
        options,
      );
      if (activeContext.current.userId !== scopeUser) return;

      const currentDate = activeContext.current.date;
      const pendingAfter = syncPendingStateForCurrent(scopeUser, currentDate);
      const remainingForCurrentDate = pendingAfter.filter((item) => item.date === currentDate);

      if (result.flushedDates.includes(currentDate)) {
        // Refresh from server quietly when this date had items synced, preserving
        // any still-pending items via overlay.
        await reload(true);
        if (activeContext.current.userId !== scopeUser || activeContext.current.date !== currentDate) {
          return;
        }
        const stillPending = getPendingSupplementToggles(scopeUser).filter(
          (item) => item.date === currentDate,
        );
        setPendingIds(buildPendingMap(getPendingSupplementToggles(scopeUser), currentDate));
        if (
          stillPending.length === 0 &&
          inFlightCountsRef.current.size === 0 &&
          errorsRef.current.size === 0
        ) {
          setSyncMessage('Saved');
        } else {
          setSyncMessage(null);
        }
      } else if (remainingForCurrentDate.length > 0) {
        setSyncMessage(null);
      }
    },
    [reload, syncPendingStateForCurrent],
  );

  // Reset per-date transient state and load server rows + queued overlay.
  useEffect(() => {
    inFlightCountsRef.current = new Map();
    setSavingIds(new Set());
    publishErrors(() => new Map());
    setSyncMessage(null);
    void reload(false);
  }, [reload, publishErrors]);

  // Drain pending supplement toggles on mount, reconnect, focus, and tab resume.
  useEffect(() => {
    if (!userId) {
      setPendingIds(new Map());
      return;
    }
    let cancelled = false;

    void flushPending(false);

    const handleOnline = () => {
      if (!cancelled) void flushPending(true);
    };
    const handleFocus = () => {
      if (!cancelled) void flushPending(false);
    };
    const handleVisibility = () => {
      if (!cancelled && document.visibilityState === 'visible') {
        void flushPending(false);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [userId, flushPending]);

  const setTaken = useCallback((supplementId: string, taken: boolean) => {
    setTakenIds((current) => {
      const next = new Set(current);
      if (taken) next.add(supplementId);
      else next.delete(supplementId);
      return next;
    });
  }, []);

  const toggle = useCallback(
    async (supplementId: string, taken: boolean): Promise<boolean> => {
      const requestedUserId = userId;
      const requestedDate = date;
      if (!requestedUserId) return false;

      const isCurrentContext = () =>
        activeContext.current.userId === requestedUserId &&
        activeContext.current.date === requestedDate;

      // Invalidate any earlier read so it cannot paint stale state over this toggle.
      readGenRef.current += 1;
      const key = `${requestedUserId}:${requestedDate}:${supplementId}`;
      const myGen = (toggleGenRef.current.get(key) ?? 0) + 1;
      toggleGenRef.current.set(key, myGen);

      setSyncMessage(null);
      publishErrors((current) => {
        if (!current.has(supplementId)) return current;
        const next = new Map(current);
        next.delete(supplementId);
        return next;
      });

      const prevCount = inFlightCountsRef.current.get(supplementId) ?? 0;
      inFlightCountsRef.current.set(supplementId, prevCount + 1);
      setSavingIds(new Set(inFlightCountsRef.current.keys()));
      setTaken(supplementId, taken);

      try {
        await saveSupplementToggleWithOfflineQueue(
          requestedUserId,
          requestedDate,
          supplementId,
          taken,
          (id, d, t) => setSupplementTaken(id, d, t, requestedUserId),
        );
        if (isCurrentContext()) {
          if (toggleGenRef.current.get(key) === myGen) {
            if (taken) serverTakenRef.current.add(supplementId);
            else serverTakenRef.current.delete(supplementId);
          }
          const pendingNow = syncPendingStateForCurrent(requestedUserId, requestedDate);
          const itemStillPending = pendingNow.some(
            (item) => item.date === requestedDate && item.supplementId === supplementId,
          );
          if (toggleGenRef.current.get(key) === myGen) {
            setTakenIds(applyQueuedSupplementToggles(serverTakenRef.current, pendingNow, requestedDate));
          }
          // The save got through, so drain other queued toggles through the
          // hook's flush: it refreshes their pending notices when it ends.
          if (pendingNow.length > 0) void flushPending(false);
          // Do not report synced if a newer queued toggle for this supplement is still pending.
          return !itemStillPending;
        }
        return true;
      } catch (e) {
        logTechnicalError('supplement-toggle', e);
        if (isCurrentContext()) {
          const pendingNow = syncPendingStateForCurrent(requestedUserId, requestedDate);
          const queuedItem = pendingNow.find(
            (item) => item.date === requestedDate && item.supplementId === supplementId,
          );
          if (queuedItem && !isDeviceStorageError(e)) {
            // Queued safely on this device: keep optimistic UI aligned with latest queued intent.
            if (toggleGenRef.current.get(key) === myGen) {
              setTaken(supplementId, queuedItem.taken);
            }
          } else if (toggleGenRef.current.get(key) === myGen) {
            // Could not queue (e.g., storage denied): revert switch and show retryable error.
            setTaken(supplementId, !taken);
            publishErrors((current) =>
              new Map(current).set(supplementId, {
                taken,
                message: friendlyErrorMessage(e, 'save'),
              }),
            );
          }
        }
        return false;
      } finally {
        if (isCurrentContext()) {
          const count = (inFlightCountsRef.current.get(supplementId) ?? 1) - 1;
          if (count <= 0) inFlightCountsRef.current.delete(supplementId);
          else inFlightCountsRef.current.set(supplementId, count);
          setSavingIds(new Set(inFlightCountsRef.current.keys()));
        }
      }
    },
    [date, userId, setTaken, publishErrors, syncPendingStateForCurrent, flushPending],
  );

  const retrySync = useCallback(async () => {
    setSyncMessage(null);
    await flushPending(true);
  }, [flushPending]);

  const retryItem = useCallback(
    async (supplementId: string) => {
      setSyncMessage(null);
      await flushPending(true, {
        retryRejected: { date: activeContext.current.date, supplementId },
      });
    },
    [flushPending],
  );

  const discardItem = useCallback(
    async (supplementId: string) => {
      const scopeUser = activeContext.current.userId;
      const scopeDate = activeContext.current.date;
      if (!scopeUser) return;
      const item = getPendingSupplementToggles(scopeUser).find(
        (queued) => queued.date === scopeDate && queued.supplementId === supplementId,
      );
      if (!item) return;
      setSyncMessage(null);
      // Remove by id under the toggle lock so an in-flight attempt can't land
      // afterwards and a newer toggle queued meanwhile survives.
      await runExclusiveSupplementToggle(scopeUser, scopeDate, supplementId, async () => {
        discardQueuedSupplementToggle(scopeUser, item.id);
      });
      if (activeContext.current.userId !== scopeUser || activeContext.current.date !== scopeDate) {
        return;
      }
      syncPendingStateForCurrent(scopeUser, scopeDate);
      // Show the server's real state for this toggle.
      await reload(true);
    },
    [reload, syncPendingStateForCurrent],
  );

  const reloadExplicit = useCallback(async () => {
    await reload(false);
  }, [reload]);

  return {
    takenIds,
    savingIds,
    errors,
    pendingIds,
    syncMessage,
    loading,
    error,
    toggle,
    retrySync,
    retryItem,
    discardItem,
    reload: reloadExplicit,
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { useAuth } from '~/context/AuthContext';
import { getDailyLog, upsertDailyLog } from '~/lib/db';
import {
  flushDailyLogSaveQueue,
  getPendingDailyLogSaves,
  hasPendingDailyLogSaves,
  saveDailyLogWithOfflineQueue,
  type QueuedDailyLogSave,
} from '~/lib/daily-log-offline-queue';
import {
  REJECTED_SAVE_MESSAGE,
  friendlyErrorMessage,
  isDeviceStorageError,
  logTechnicalError,
} from '~/lib/user-errors';
import type { DailyLog } from '~/lib/types';

interface UseDailyLogResult {
  /** The row for the current (user, date) only — never a previous key's row. */
  log: DailyLog | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** Non-null when the last read of this date's daily_logs row failed. */
  loadError: string | null;
  /** Current date still has a queued save that has not reached the server. */
  pending: boolean;
  /** Upsert a partial patch onto the day's row (creates it if missing). */
  save: (patch: Partial<DailyLog>) => Promise<DailyLog | null>;
  /**
   * Re-read the row. Resolves with the row it published, or null when the read
   * failed, found nothing, or was superseded by a newer read/key.
   */
  reload: (options?: { silent?: boolean }) => Promise<DailyLog | null>;
}

/** Loaded row tagged with the (user, date) it was loaded for. */
interface KeyedLog {
  userId: string | undefined;
  date: string;
  log: DailyLog | null;
}

function upsertForDate(userId: string, date: string, patch: Partial<DailyLog>): Promise<DailyLog> {
  return upsertDailyLog(
    {
      user_id: userId,
      log_date: date,
      day_of_week: format(parseISO(date), 'EEEE'),
      ...patch,
    },
    userId,
  );
}

function pendingFor(userId: string, date: string) {
  return getPendingDailyLogSaves(userId).find(
    (item) => item.date === date && Object.keys(item.patch).length > 0,
  );
}

/**
 * Copy for a queued save. A change the server refused gets no promise to
 * sync. Items from older builds carry no failure kind and keep the
 * will-sync copy. `error` defaults to the item's stored last error.
 */
function queuedNotice(item: QueuedDailyLogSave, error: unknown = item.lastError): string {
  if (item.lastFailureKind === 'rejected') return REJECTED_SAVE_MESSAGE;
  return friendlyErrorMessage(error, 'save-queued');
}

/** CRUD for one daily_logs row, keyed by (current user, date). */
export function useDailyLog(date: string): UseDailyLogResult {
  const { user } = useAuth();
  const userId = user?.id;
  // The row is stored with its key and only returned while that key is
  // current. A failed read for a new date (or a render after the date changed
  // but before the next read) can never hand back the previous day's row, so
  // callers cannot write against the wrong day's id.
  const [keyed, setKeyed] = useState<KeyedLog>({ userId, date, log: null });
  const log = keyed.userId === userId && keyed.date === date ? keyed.log : null;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Reads and flushes keep the generation they started with. A newer save,
  // selection, or read must be the only one allowed to publish.
  const readGen = useRef(0);

  const setLogFor = useCallback(
    (scopeUser: string | undefined, scopeDate: string, next: DailyLog | null) => {
      setKeyed({ userId: scopeUser, date: scopeDate, log: next });
    },
    [],
  );

  const reload = useCallback(async (options?: { silent?: boolean }): Promise<DailyLog | null> => {
    const gen = ++readGen.current;
    const scopeUser = userId;
    const scopeDate = date;
    if (!scopeUser) {
      if (gen === readGen.current) {
        setLogFor(scopeUser, scopeDate, null);
        setLoadError(null);
        setLoading(false);
      }
      return null;
    }
    // A silent reload shows no loading state, so a known failure stays reported
    // until a read succeeds: null here would claim the server state is known.
    if (!options?.silent) {
      setLoading(true);
      setLoadError(null);
    }
    setError(null);
    try {
      const row = await getDailyLog(scopeUser, scopeDate);
      if (gen !== readGen.current) return null;
      setLoadError(null);
      const item = pendingFor(scopeUser, scopeDate);
      setPending(Boolean(item));
      const published = item && row ? { ...row, ...item.patch } : row;
      setLogFor(scopeUser, scopeDate, published);
      if (item?.lastError) setError(queuedNotice(item));
      return published;
    } catch (e) {
      if (gen !== readGen.current) return null;
      logTechnicalError('daily-log-load', e);
      const friendly = friendlyErrorMessage(e, 'load');
      // Server state for this date is unknown: never keep an older row.
      setLogFor(scopeUser, scopeDate, null);
      setLoadError(friendly);
      setError(friendly);
      return null;
    } finally {
      if (gen === readGen.current) setLoading(false);
    }
  }, [userId, date, setLogFor]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Drain queued saves on mount and on reconnect. A partial failure for this
  // date must stay visible: reloading the server row would drop the fields
  // still queued and clear the sync error.
  useEffect(() => {
    if (!userId) {
      setPending(false);
      return;
    }
    const scopeUser = userId;
    const scopeDate = date;
    let cancelled = false;

    const drain = () => {
      const gen = readGen.current;
      const itemNow = pendingFor(scopeUser, scopeDate);
      setPending(Boolean(itemNow));
      if (!hasPendingDailyLogSaves(scopeUser)) return;
      void flushDailyLogSaveQueue(scopeUser, (flushDate, patch) =>
        upsertForDate(scopeUser, flushDate, patch),
      ).then((result) => {
        if (cancelled || gen !== readGen.current) return;
        const item = pendingFor(scopeUser, scopeDate);
        if (item) {
          setPending(true);
          if (item.lastError) setError(queuedNotice(item));
          setKeyed((current) =>
            current.userId === scopeUser && current.date === scopeDate && current.log
              ? { ...current, log: { ...current.log, ...item.patch } }
              : current,
          );
          return;
        }
        setPending(false);
        if (result.flushedDates.includes(scopeDate)) void reload();
      }).catch((e: unknown) => logTechnicalError('daily-log-flush', e));
    };

    drain();

    const handleOnline = () => {
      if (!cancelled) drain();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
    };
  }, [userId, date, reload]);

  const save = useCallback(
    async (patch: Partial<DailyLog>): Promise<DailyLog | null> => {
      if (!userId) return null;
      const gen = ++readGen.current;
      const scopeUser = userId;
      const scopeDate = date;
      setSaving(true);
      setError(null);
      try {
        const saved = await saveDailyLogWithOfflineQueue(scopeUser, scopeDate, patch, (d, p) =>
          upsertForDate(scopeUser, d, p),
        );
        if (gen !== readGen.current) return saved;
        const item = pendingFor(scopeUser, scopeDate);
        setPending(Boolean(item));
        setLogFor(scopeUser, scopeDate, item ? { ...saved, ...item.patch } : saved);
        if (item?.lastError) setError(queuedNotice(item));
        return saved;
      } catch (e) {
        if (gen === readGen.current) {
          logTechnicalError('daily-log-save', e);
          const queued = pendingFor(scopeUser, scopeDate);
          setPending(Boolean(queued));
          setError(
            queued && !isDeviceStorageError(e)
              ? queuedNotice(queued, e)
              : friendlyErrorMessage(e, 'save'),
          );
        }
        return null;
      } finally {
        if (gen === readGen.current) setSaving(false);
      }
    },
    [userId, date, setLogFor],
  );

  return { log, loading, saving, error, loadError, pending, save, reload };
}

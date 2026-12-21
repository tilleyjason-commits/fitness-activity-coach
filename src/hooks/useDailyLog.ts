import { useCallback, useEffect, useRef, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { useAuth } from '~/context/AuthContext';
import { getDailyLog, upsertDailyLog } from '~/lib/db';
import {
  flushDailyLogSaveQueue,
  getPendingDailyLogSaves,
  hasPendingDailyLogSaves,
  saveDailyLogWithOfflineQueue,
} from '~/lib/daily-log-offline-queue';
import type { DailyLog } from '~/lib/types';

interface UseDailyLogResult {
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
  reload: () => Promise<void>;
}

function upsertForDate(userId: string, date: string, patch: Partial<DailyLog>): Promise<DailyLog> {
  return upsertDailyLog({
    user_id: userId,
    log_date: date,
    day_of_week: format(parseISO(date), 'EEEE'),
    ...patch,
  });
}

function pendingFor(userId: string, date: string) {
  return getPendingDailyLogSaves(userId).find(
    (item) => item.date === date && Object.keys(item.patch).length > 0,
  );
}

/** CRUD for one daily_logs row, keyed by (current user, date). */
export function useDailyLog(date: string): UseDailyLogResult {
  const { user } = useAuth();
  const userId = user?.id;
  const [log, setLog] = useState<DailyLog | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Reads and flushes keep the generation they started with. A newer save,
  // selection, or read must be the only one allowed to publish.
  const readGen = useRef(0);

  const reload = useCallback(async () => {
    const gen = ++readGen.current;
    const scopeUser = userId;
    const scopeDate = date;
    if (!scopeUser) {
      if (gen === readGen.current) {
        setLog(null);
        setLoadError(null);
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    setError(null);
    setLoadError(null);
    try {
      const row = await getDailyLog(scopeUser, scopeDate);
      if (gen !== readGen.current) return;
      const item = pendingFor(scopeUser, scopeDate);
      setPending(Boolean(item));
      setLog(item && row ? { ...row, ...item.patch } : row);
      if (item?.lastError) setError(item.lastError);
    } catch (e) {
      if (gen !== readGen.current) return;
      const message = e instanceof Error ? e.message : 'Failed to load log';
      // Server state for this date is unknown: never keep an older row.
      setLog(null);
      setLoadError(message);
      setError(message);
    } finally {
      if (gen === readGen.current) setLoading(false);
    }
  }, [userId, date]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Drain queued saves once a user is available. A partial failure for this
  // date must stay visible: reloading the server row would drop the fields
  // still queued and clear the sync error.
  useEffect(() => {
    if (!userId) {
      setPending(false);
      return;
    }
    const scopeUser = userId;
    const scopeDate = date;
    const gen = readGen.current;
    const itemNow = pendingFor(scopeUser, scopeDate);
    setPending(Boolean(itemNow));
    if (!hasPendingDailyLogSaves(scopeUser)) return;
    let cancelled = false;
    void flushDailyLogSaveQueue(scopeUser, (flushDate, patch) => upsertForDate(scopeUser, flushDate, patch)).then(
      (result) => {
        if (cancelled || gen !== readGen.current) return;
        const item = pendingFor(scopeUser, scopeDate);
        if (item) {
          setPending(true);
          if (item.lastError) setError(item.lastError);
          setLog((current) => (current ? { ...current, ...item.patch } : current));
          return;
        }
        setPending(false);
        if (result.flushedDates.includes(scopeDate)) void reload();
      },
    );
    return () => {
      cancelled = true;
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
        setLog(item ? { ...saved, ...item.patch } : saved);
        if (item?.lastError) setError(item.lastError);
        return saved;
      } catch (e) {
        if (gen === readGen.current) {
          setError(e instanceof Error ? e.message : 'Failed to save log');
          setPending(Boolean(pendingFor(scopeUser, scopeDate)));
        }
        return null;
      } finally {
        if (gen === readGen.current) setSaving(false);
      }
    },
    [userId, date],
  );

  return { log, loading, saving, error, loadError, pending, save, reload };
}

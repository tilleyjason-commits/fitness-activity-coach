export type LiveSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

/**
 * A queue flush finishing in this browser context must not paint "saved" or
 * replace an error while a newer live save is still pending, in flight, or
 * failed. Null means leave the live status alone.
 */
export function statusAfterOfflineFlush(
  liveStatus: LiveSaveStatus | null,
  result: { flushed: number; lastError: string | null },
): { status: 'saved' | 'error'; error: string | null } | null {
  if (liveStatus === 'pending' || liveStatus === 'saving' || liveStatus === 'error') return null;
  if (result.lastError) return { status: 'error', error: result.lastError };
  if (result.flushed > 0) return { status: 'saved', error: null };
  return null;
}

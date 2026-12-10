import { describe, expect, it } from 'vitest';
import { statusAfterOfflineFlush } from '~/lib/offline-flush-status';

describe('statusAfterOfflineFlush', () => {
  it('does not claim saved while a newer edit is still pending or saving', () => {
    const result = { flushed: 1, lastError: null };
    expect(statusAfterOfflineFlush('pending', result)).toBeNull();
    expect(statusAfterOfflineFlush('saving', result)).toBeNull();
  });

  it('does not replace a newer save error with a stale flush acknowledgement', () => {
    expect(statusAfterOfflineFlush('error', { flushed: 1, lastError: null })).toBeNull();
    expect(statusAfterOfflineFlush('error', { flushed: 0, lastError: 'old' })).toBeNull();
  });

  it('does not turn partial sync into Saved when a later queued write failed', () => {
    const partial = { flushed: 1, remaining: 1, lastError: 'newer write failed' };
    expect(statusAfterOfflineFlush('idle', partial)).toEqual({
      status: 'error',
      error: 'newer write failed',
    });
  });

  it('reports the flush when no newer live save is in progress', () => {
    expect(statusAfterOfflineFlush('idle', { flushed: 1, lastError: null })).toEqual({
      status: 'saved',
      error: null,
    });
    expect(statusAfterOfflineFlush(null, { flushed: 0, lastError: 'down' })).toEqual({
      status: 'error',
      error: 'down',
    });
  });
});

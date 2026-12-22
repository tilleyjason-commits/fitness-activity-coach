import { beforeEach, describe, expect, it, vi } from 'vitest';

const { calls, remove, list, rowDelete, upsert } = vi.hoisted(() => ({
  calls: [] as string[],
  remove: vi.fn(),
  list: vi.fn(),
  rowDelete: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock('./supabase', () => ({
  supabase: {
    storage: {
      from: () => ({
        remove: (...a: unknown[]) => {
          calls.push('file');
          return remove(...a);
        },
        list: (...a: unknown[]) => list(...a),
      }),
    },
    from: () => ({
      delete: () => ({
        eq: (...a: unknown[]) => {
          calls.push('row');
          return rowDelete(...a);
        },
      }),
      upsert: (...a: unknown[]) => upsert(...a),
    }),
  },
}));

import { deleteProgressPhoto, saveMeasurement } from './plan-repo';

const PHOTO = { id: 'p1', storagePath: 'user-1/abc.jpg' };

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  remove.mockResolvedValue({ data: [{ name: PHOTO.storagePath }], error: null });
  list.mockResolvedValue({ data: [], error: null });
  rowDelete.mockResolvedValue({ error: null });
  upsert.mockResolvedValue({ error: null });
});

describe('deleteProgressPhoto', () => {
  it('removes the file before the row', async () => {
    await deleteProgressPhoto(PHOTO);
    expect(remove).toHaveBeenCalledExactlyOnceWith([PHOTO.storagePath]);
    expect(calls).toEqual(['file', 'row']);
  });

  it('fails and keeps the row when Storage returns an error', async () => {
    remove.mockResolvedValue({ data: null, error: { message: 'storage_503', statusCode: '503' } });
    const result = deleteProgressPhoto(PHOTO);
    await expect(result).rejects.toThrow(/could not delete this photo/i);
    await expect(result).rejects.not.toThrow(/storage_503/);
    expect(rowDelete).not.toHaveBeenCalled();
  });

  it('fails and keeps the row when nothing was removed and the file is still there', async () => {
    remove.mockResolvedValue({ data: [], error: null });
    list.mockResolvedValue({ data: [{ name: 'abc.jpg', id: 'o1' }], error: null });
    await expect(deleteProgressPhoto(PHOTO)).rejects.toThrow(/could not delete this photo/i);
    expect(rowDelete).not.toHaveBeenCalled();
  });

  it('fails when it cannot confirm that the file is gone', async () => {
    remove.mockResolvedValue({ data: [], error: null });
    list.mockResolvedValue({ data: null, error: { message: 'offline' } });
    await expect(deleteProgressPhoto(PHOTO)).rejects.toThrow(/could not delete this photo/i);
    expect(rowDelete).not.toHaveBeenCalled();
  });

  it('a retry finishes the row when the file went away the first time', async () => {
    rowDelete.mockResolvedValueOnce({ error: { message: 'timeout' } });
    await expect(deleteProgressPhoto(PHOTO)).rejects.toThrow(/try again/i);
    remove.mockResolvedValue({ data: [], error: null });
    await expect(deleteProgressPhoto(PHOTO)).resolves.toBeUndefined();
    expect(rowDelete).toHaveBeenCalledTimes(2);
  });
});

describe('saveMeasurement', () => {
  const blank = { chestIn: null, armIn: null, thighIn: null, hipIn: null, neckIn: null, calfIn: null };

  it('sends only what was filled in, so earlier values for that date survive', async () => {
    await saveMeasurement('user-1', { measuredOn: '2026-12-21', ...blank, armIn: 15, notes: '' });
    expect(upsert).toHaveBeenCalledExactlyOnceWith(
      { user_id: 'user-1', measured_on: '2026-12-21', arm_in: 15 },
      { onConflict: 'user_id,measured_on' },
    );
  });

  it('includes a note when one is written', async () => {
    await saveMeasurement('user-1', { measuredOn: '2026-12-21', ...blank, chestIn: 40, notes: 'relaxed' });
    expect(upsert.mock.calls[0][0]).toEqual({
      user_id: 'user-1', measured_on: '2026-12-21', chest_in: 40, notes: 'relaxed',
    });
  });
});

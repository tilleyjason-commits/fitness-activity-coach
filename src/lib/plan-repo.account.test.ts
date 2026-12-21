import { beforeEach, describe, expect, it, vi } from 'vitest';

const { storageList, storageRemove, rpcMock, getSessionMock, getUserMock } = vi.hoisted(() => ({
  storageList: vi.fn(),
  storageRemove: vi.fn(),
  rpcMock: vi.fn(),
  getSessionMock: vi.fn(),
  getUserMock: vi.fn(),
}));

const MARKER = 'fac-pending-account-deletion-v1:uid-1';

vi.mock('./supabase', () => ({
  supabase: {
    auth: { getSession: getSessionMock, getUser: getUserMock },
    storage: {
      from: () => ({
        list: storageList,
        remove: storageRemove,
      }),
    },
    rpc: rpcMock,
  },
}));

import { deleteOwnAccount } from './plan-repo';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  getUserMock.mockResolvedValue({ data: { user: { id: 'uid-1' } }, error: null });
  getSessionMock.mockResolvedValue({ data: { session: { user: { id: 'uid-1' } } } });
  storageList.mockResolvedValue({ data: [], error: null });
  storageRemove.mockResolvedValue({ data: [], error: null });
  rpcMock.mockResolvedValue({ data: null, error: null });
});

describe('deleteOwnAccount', () => {
  it('paginates storage listing, removes all objects, re-lists to confirm empty, then calls RPC', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: `id-${i}`,
      name: `photo-${i}.jpg`,
      metadata: { size: 123 },
    }));
    const page2 = [{ id: 'id-100', name: 'photo-100.jpg', metadata: { size: 123 } }];

    storageList
      .mockResolvedValueOnce({ data: page1, error: null })
      .mockResolvedValueOnce({ data: page2, error: null })
      .mockResolvedValueOnce({ data: [], error: null }); // confirm empty

    await deleteOwnAccount('uid-1');

    expect(storageList).toHaveBeenNthCalledWith(1, 'uid-1', { limit: 100, offset: 0 });
    expect(storageList).toHaveBeenNthCalledWith(2, 'uid-1', { limit: 100, offset: 100 });
    expect(storageList).toHaveBeenNthCalledWith(3, 'uid-1', { limit: 1, offset: 0 });

    expect(storageRemove).toHaveBeenCalledTimes(2);
    expect(storageRemove.mock.calls[0][0]).toHaveLength(100);
    expect(storageRemove.mock.calls[0][0][0]).toBe('uid-1/photo-0.jpg');
    expect(storageRemove.mock.calls[1][0]).toEqual(['uid-1/photo-100.jpg']);

    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('delete_own_account');
    // Confirm RPC ran AFTER storage removal and re-list
    expect(rpcMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      storageList.mock.invocationCallOrder[2],
    );
  });

  it('aborts before calling RPC if re-list still finds objects', async () => {
    storageList
      .mockResolvedValueOnce({ data: [{ id: '1', name: 'a.jpg', metadata: {} }], error: null })
      .mockResolvedValueOnce({ data: [{ id: '1', name: 'a.jpg', metadata: {} }], error: null });

    await expect(deleteOwnAccount('uid-1')).rejects.toThrow(/progress photos/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('maps storage remove failure to plain copy without calling RPC', async () => {
    storageList.mockResolvedValueOnce({ data: [{ id: '1', name: 'a.jpg', metadata: {} }], error: null });
    storageRemove.mockResolvedValueOnce({
      data: null,
      error: { message: 'storage_internal_500: bucket policy boom' },
    });

    const promise = deleteOwnAccount('uid-1');
    await expect(promise).rejects.toThrow(/progress photos/i);
    await expect(promise).rejects.not.toThrow(/storage_internal_500|bucket policy/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('maps RPC errors (photos_remaining and raw DB messages) to plain user copy', async () => {
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'photos_remaining' },
    });
    const p1 = deleteOwnAccount('uid-1');
    await expect(p1).rejects.toThrow(/photos/i);
    await expect(p1).rejects.not.toThrow(/photos_remaining/);

    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { code: '42501', message: 'Direct deletion from storage tables is not allowed.' },
    });
    const p2 = deleteOwnAccount('uid-1');
    await expect(p2).rejects.toThrow(/could not delete your account/i);
    await expect(p2).rejects.not.toThrow(/storage tables/i);
  });

  it('descends into virtual subfolders and removes nested objects by full path', async () => {
    storageList.mockImplementation(async (folder: string, opts: { limit: number }) => {
      if (opts.limit === 1) return { data: [], error: null }; // confirm empty
      if (folder === 'uid-1') {
        return {
          data: [
            { id: null, name: 'sub', metadata: null },
            { id: 'a', name: 'a.jpg', metadata: { size: 1 } },
          ],
          error: null,
        };
      }
      if (folder === 'uid-1/sub') {
        return { data: [{ id: 'x', name: 'x.jpg', metadata: { size: 1 } }], error: null };
      }
      return { data: [], error: null };
    });

    await deleteOwnAccount('uid-1');

    expect(storageList).toHaveBeenCalledWith('uid-1/sub', { limit: 100, offset: 0 });
    expect(storageRemove).toHaveBeenCalledTimes(1);
    expect(storageRemove.mock.calls[0][0]).toEqual(['uid-1/a.jpg', 'uid-1/sub/x.jpg']);
    expect(storageRemove.mock.calls[0][0]).not.toContain('uid-1/sub');
    expect(rpcMock).toHaveBeenCalledExactlyOnceWith('delete_own_account');
  });

  it('removes the pending-deletion marker when the RPC is refused with a database code', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'photos_remaining' } });
    await expect(deleteOwnAccount('uid-1')).rejects.toThrow(/photos/i);
    expect(localStorage.getItem(MARKER)).toBeNull();
    expect(getUserMock).not.toHaveBeenCalled();
  });
});

describe('deleteOwnAccount when the RPC response is lost', () => {
  it('writes the pending-deletion marker before calling the RPC', async () => {
    let markerDuringRpc: string | null = null;
    rpcMock.mockImplementationOnce(async () => {
      markerDuringRpc = localStorage.getItem(MARKER);
      return { data: null, error: null };
    });
    await deleteOwnAccount('uid-1');
    expect(markerDuringRpc).not.toBeNull();
  });

  it('completes when the RPC throws but getUser reports user_not_found', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthApiError', status: 403, code: 'user_not_found', message: 'User from sub claim in JWT does not exist' },
    });

    await expect(deleteOwnAccount('uid-1')).resolves.toBeUndefined();
    expect(getUserMock).toHaveBeenCalledTimes(1);
    // The marker stays until device cleanup runs (Settings or the safety net).
    expect(localStorage.getItem(MARKER)).not.toBeNull();
  });

  it('treats a PostgREST transport error (no code) the same way', async () => {
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' },
    });
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthApiError', status: 403, code: 'user_not_found', message: 'User not found' },
    });

    await expect(deleteOwnAccount('uid-1')).resolves.toBeUndefined();
  });

  it.each([401, 403, 404])('does not read a bare %i (no auth code) as a deleted account', async (status) => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthApiError', status, message: 'Invalid API key' },
    });

    await expect(deleteOwnAccount('uid-1')).rejects.toThrow(/could not delete your account/i);
    expect(localStorage.getItem(MARKER)).not.toBeNull();
  });

  it('is a real failure with plain copy when getUser shows the user still exists', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({ data: { user: { id: 'uid-1' } }, error: null });

    const p = deleteOwnAccount('uid-1');
    await expect(p).rejects.toThrow(/could not delete your account/i);
    await expect(p).rejects.not.toThrow(/Failed to fetch/i);
    expect(localStorage.getItem(MARKER)).toBeNull();
  });

  it('keeps the marker and shows plain copy when getUser cannot answer either', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' },
    });

    const p = deleteOwnAccount('uid-1');
    await expect(p).rejects.toThrow(/could not delete your account/i);
    await expect(p).rejects.not.toThrow(/Failed to fetch/i);
    expect(localStorage.getItem(MARKER)).not.toBeNull();
  });

  it('does not read an invalid-token answer as a deleted account', async () => {
    rpcMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    getUserMock.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthApiError', status: 403, code: 'bad_jwt', message: 'invalid JWT' },
    });

    await expect(deleteOwnAccount('uid-1')).rejects.toThrow(/could not delete your account/i);
    expect(localStorage.getItem(MARKER)).not.toBeNull();
  });
});

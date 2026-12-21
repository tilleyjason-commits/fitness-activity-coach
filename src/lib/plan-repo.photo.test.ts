import { beforeEach, describe, expect, it, vi } from 'vitest';

const { encodeProgressPhotoMock, storageUpload, storageRemove, dbInsert } = vi.hoisted(() => ({
  encodeProgressPhotoMock: vi.fn(),
  storageUpload: vi.fn(),
  storageRemove: vi.fn(),
  dbInsert: vi.fn(),
}));

vi.mock('./progress-photo', () => ({
  PHOTO_MAX_SOURCE_BYTES: 25 * 1024 * 1024,
  encodeProgressPhoto: (...args: unknown[]) => encodeProgressPhotoMock(...args),
}));

vi.mock('./supabase', () => ({
  supabase: {
    storage: {
      from: () => ({
        upload: storageUpload,
        remove: storageRemove,
      }),
    },
    from: () => ({
      insert: dbInsert,
    }),
  },
}));

import { PHOTO_MAX_BYTES, uploadProgressPhoto } from './plan-repo';

const reencodedBlob = new Blob(['clean-jpeg'], { type: 'image/jpeg' });

beforeEach(() => {
  vi.clearAllMocks();
  encodeProgressPhotoMock.mockResolvedValue(reencodedBlob);
  storageUpload.mockResolvedValue({ error: null });
  storageRemove.mockResolvedValue({ error: null });
  dbInsert.mockResolvedValue({ error: null });
});

describe('uploadProgressPhoto', () => {
  it('uploads the re-encoded JPEG blob to a random .jpg path with no original filename', async () => {
    const rawFile = new File(['raw-with-exif'], 'my-secret-home-photo.png', {
      type: 'image/png',
    });

    await uploadProgressPhoto('user-42', rawFile, '2026-12-21', 'Week 4');

    expect(encodeProgressPhotoMock).toHaveBeenCalledExactlyOnceWith(rawFile, PHOTO_MAX_BYTES);
    expect(storageUpload).toHaveBeenCalledTimes(1);

    const [uploadedPath, uploadedBody, options] = storageUpload.mock.calls[0];
    expect(uploadedPath).toMatch(/^user-42\/[0-9a-f-]{36}\.jpg$/i);
    expect(uploadedPath).not.toContain('my-secret-home-photo');
    expect(uploadedPath).not.toContain('.png');
    expect(uploadedBody).toBe(reencodedBlob);
    expect(options).toEqual({ contentType: 'image/jpeg', upsert: false });

    expect(dbInsert).toHaveBeenCalledWith({
      user_id: 'user-42',
      taken_on: '2026-12-21',
      storage_path: uploadedPath,
      caption: 'Week 4',
    });
  });

  it('removes the uploaded storage object if the metadata row insert fails', async () => {
    dbInsert.mockResolvedValueOnce({ error: { message: 'insert failed' } });
    const rawFile = new File(['raw'], 'selfie.jpg', { type: 'image/jpeg' });

    await expect(uploadProgressPhoto('user-42', rawFile, '2026-12-21', '')).rejects.toThrow();
    const [uploadedPath] = storageUpload.mock.calls[0];
    expect(storageRemove).toHaveBeenCalledExactlyOnceWith([uploadedPath]);
  });
});

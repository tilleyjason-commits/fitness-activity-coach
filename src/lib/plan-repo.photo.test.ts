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

describe('uploadProgressPhoto error copy', () => {
  const rawFile = () => new File(['raw'], 'selfie.jpg', { type: 'image/jpeg' });

  it('maps an oversize upload to plain copy and logs the technical detail', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    storageUpload.mockResolvedValueOnce({
      error: { statusCode: '413', message: 'The object exceeded the maximum allowed size' },
    });

    const p = uploadProgressPhoto('user-42', rawFile(), '2026-12-21', '');
    await expect(p).rejects.toThrow(/too large/i);
    await expect(p).rejects.not.toThrow(/exceeded the maximum allowed size/i);
    expect(consoleError).toHaveBeenCalled();
    expect(JSON.stringify(consoleError.mock.calls)).toMatch(/exceeded the maximum allowed size/);
    expect(dbInsert).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('maps a row-level security upload rejection to plain sign-in copy', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    storageUpload.mockResolvedValueOnce({
      error: { statusCode: '403', message: 'new row violates row-level security policy' },
    });

    const p = uploadProgressPhoto('user-42', rawFile(), '2026-12-21', '');
    await expect(p).rejects.toThrow(/sign in again/i);
    await expect(p).rejects.not.toThrow(/row-level security/i);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('maps an unknown upload failure to plain connection copy', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    storageUpload.mockResolvedValueOnce({ error: { message: 'storage_internal_500: boom' } });

    const p = uploadProgressPhoto('user-42', rawFile(), '2026-12-21', '');
    await expect(p).rejects.toThrow(/could not upload this photo/i);
    await expect(p).rejects.not.toThrow(/storage_internal_500/);
    consoleError.mockRestore();
  });

  it('maps a raw insert error to plain copy, logs it, and still removes the object', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbInsert.mockResolvedValueOnce({
      error: { code: '42501', message: 'new row violates row-level security policy for table "progress_photos"' },
    });

    const p = uploadProgressPhoto('user-42', rawFile(), '2026-12-21', '');
    await expect(p).rejects.toThrow(/sign in again/i);
    await expect(p).rejects.not.toThrow(/row-level security|progress_photos/i);
    expect(storageRemove).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consoleError.mock.calls)).toMatch(/row-level security/);
    consoleError.mockRestore();
  });

  it('maps an unknown insert error to plain save copy', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    dbInsert.mockResolvedValueOnce({ error: { code: '23514', message: 'violates check constraint "caption_len"' } });

    const p = uploadProgressPhoto('user-42', rawFile(), '2026-12-21', '');
    await expect(p).rejects.toThrow(/could not save this photo/i);
    await expect(p).rejects.not.toThrow(/check constraint/i);
    consoleError.mockRestore();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeProgressPhoto, PROGRESS_PHOTO_MAX_EDGE } from './progress-photo';

let mockNaturalWidth = 4000;
let mockNaturalHeight = 3000;
let decodeShouldFail = false;
let toBlobHandler: (
  cb: BlobCallback,
  type?: string,
  quality?: number,
) => void;

const drawImageSpy = vi.fn();
const fillRectSpy = vi.fn();
const createObjectUrlSpy = vi.fn(() => 'blob:mock-photo');
const revokeObjectUrlSpy = vi.fn();
const createdCanvases: Array<{ width: number; height: number }> = [];

const origCreateElement = document.createElement.bind(document);

beforeEach(() => {
  vi.clearAllMocks();
  createdCanvases.length = 0;
  mockNaturalWidth = 4000;
  mockNaturalHeight = 3000;
  decodeShouldFail = false;
  toBlobHandler = (cb, type) => cb(new Blob(['jpeg-bytes'], { type: type ?? 'image/jpeg' }));

  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: createObjectUrlSpy,
    revokeObjectURL: revokeObjectUrlSpy,
  });

  vi.stubGlobal(
    'Image',
    class MockImage {
      src = '';
      get naturalWidth() {
        return mockNaturalWidth;
      }
      get naturalHeight() {
        return mockNaturalHeight;
      }
      decode() {
        if (decodeShouldFail) return Promise.reject(new Error('decode failed'));
        return Promise.resolve();
      }
    },
  );

  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag === 'canvas') {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          fillStyle: '',
          fillRect: fillRectSpy,
          drawImage: drawImageSpy,
        }),
        toBlob: (cb: BlobCallback, type?: string, quality?: number) => {
          createdCanvases.push({ width: canvas.width, height: canvas.height });
          toBlobHandler(cb, type, quality);
        },
      };
      return canvas as unknown as HTMLCanvasElement;
    }
    return origCreateElement(tag);
  }) as typeof document.createElement);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('encodeProgressPhoto', () => {
  it('caps the longest side at 2048 px preserving aspect ratio and outputs image/jpeg', async () => {
    const file = new File(['raw-png'], 'IMG_1234_GPS.png', { type: 'image/png' });
    const blob = await encodeProgressPhoto(file, 10 * 1024 * 1024);

    expect(blob.type).toBe('image/jpeg');
    expect(createdCanvases[0]).toEqual({ width: PROGRESS_PHOTO_MAX_EDGE, height: 1536 });
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-photo');
  });

  it('does not upscale images smaller than 2048 px', async () => {
    mockNaturalWidth = 800;
    mockNaturalHeight = 1200;
    const file = new File(['raw'], 'small.webp', { type: 'image/webp' });
    await encodeProgressPhoto(file, 10 * 1024 * 1024);

    expect(createdCanvases[0]).toEqual({ width: 800, height: 1200 });
  });

  it('steps quality down from 0.9 to 0.8 to 0.7 to fit within maxBytes', async () => {
    const qualities: number[] = [];
    toBlobHandler = (cb, type, quality = 0.9) => {
      qualities.push(quality);
      const size = quality > 0.75 ? 2000 : 500;
      cb(new Blob([new Uint8Array(size)], { type: type ?? 'image/jpeg' }));
    };

    const file = new File(['raw'], 'big.jpg', { type: 'image/jpeg' });
    const blob = await encodeProgressPhoto(file, 1000);

    expect(qualities).toEqual([0.9, 0.8, 0.7]);
    expect(blob.size).toBe(500);
  });

  it('fails with plain copy if all quality steps exceed maxBytes', async () => {
    toBlobHandler = (cb, type) => {
      cb(new Blob([new Uint8Array(5000)], { type: type ?? 'image/jpeg' }));
    };
    const file = new File(['raw'], 'huge.jpg', { type: 'image/jpeg' });

    await expect(encodeProgressPhoto(file, 1000)).rejects.toThrow(/too large/i);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-photo');
  });

  it('revokes object URL even when image decode fails', async () => {
    decodeShouldFail = true;
    const file = new File(['corrupt'], 'bad.jpg', { type: 'image/jpeg' });

    await expect(encodeProgressPhoto(file, 1000)).rejects.toThrow(/could not be opened/i);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-photo');
  });
});

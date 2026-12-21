/**
 * Re-encodes a progress photo in the browser as a JPEG capped at 2048 px on
 * its longest side. Drawing through a fresh canvas strips camera EXIF, GPS
 * coordinates, and embedded comments before anything leaves the device.
 */

export const PROGRESS_PHOTO_MAX_EDGE = 2048;
export const PHOTO_MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const JPEG_QUALITIES = [0.9, 0.8, 0.7] as const;

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
  });
}

export async function encodeProgressPhoto(file: File, maxBytes: number): Promise<Blob> {
  if (file.size === 0) {
    throw new Error('This photo has no image data.');
  }
  if (file.size > PHOTO_MAX_SOURCE_BYTES) {
    throw new Error(
      `That photo is too large. Choose a photo smaller than ${PHOTO_MAX_SOURCE_BYTES / (1024 * 1024)} MB.`,
    );
  }

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error('This photo could not be opened. Try choosing a JPEG, PNG, or WebP photo.');
    }
    if (!image.naturalWidth || !image.naturalHeight) {
      throw new Error('This photo has no image data.');
    }

    const longest = Math.max(image.naturalWidth, image.naturalHeight);
    const scale = Math.min(1, PROGRESS_PHOTO_MAX_EDGE / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Photo preparation is not supported in this browser.');
    }
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    for (const quality of JPEG_QUALITIES) {
      const blob = await canvasToJpegBlob(canvas, quality);
      if (blob && blob.type === 'image/jpeg' && blob.size > 0 && blob.size <= maxBytes) {
        return blob;
      }
    }
    throw new Error('This photo is still too large after resizing. Try a smaller photo.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

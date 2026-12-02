const MAX_SOURCE_BYTES = 25_000_000;
const MAX_PHOTO_EDGE = 1280;
// Base64 budget for less than 1 MB of JPEG data; match the Edge Function's cap.
const MAX_DATA_URL_CHARS = 1_330_000;
const ACCEPTED_TYPES = /^image\/(?:jpeg|jpg|png|webp|heic|heif|avif|gif|bmp)$/i;

/** Draw the image into a fresh JPEG so filenames and source metadata (e.g. GPS) are not uploaded. */
export async function encodeMealPhoto(file: File): Promise<string> {
  if (file.size === 0 || (file.type && !ACCEPTED_TYPES.test(file.type))) {
    throw new Error('Choose a supported photo, such as JPEG, PNG, or WebP.');
  }
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Choose a photo smaller than 25 MB.');

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error('This photo could not be opened. Try the camera or choose a JPEG or PNG.');
    }
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('This photo has no image data.');

    const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Photo analysis is not supported in this browser.');
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.82, 0.65, 0.5]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality);
      if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length <= MAX_DATA_URL_CHARS) return jpeg;
    }
    throw new Error('This photo could not be prepared. Try a smaller photo or add food manually.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Formats every engine accepts inline; the composer converts anything else (`lib/image-prepare.ts`). */
export const NATIVE_IMAGE_MIME_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Server-side hard caps for one message. The composer already sends less. */
export const MAX_ATTACHED_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHED_IMAGES = 40;
// 48MB as base64: below the 64MB engine transport and the 128MB Claude API request limits.
export const MAX_ATTACHED_IMAGES_TOTAL_BYTES = 36 * 1024 * 1024;

/** Largest image the composer reads from disk; it is shrunk before sending. */
export const MAX_SOURCE_IMAGE_BYTES = 100 * 1024 * 1024;
// Stays below the Claude API's 10MB base64 limit per image. Larger images are re-encoded.
const MAX_SENT_IMAGE_BYTES = 7 * 1024 * 1024;
// Set aside for every free slot, so a message can always hold MAX_ATTACHED_IMAGES.
const MIN_SENT_IMAGE_BYTES = 256 * 1024;

export interface Base64ImageAttachment {
  data: string;
  mimeType: string;
}

/**
 * Byte limit for the next image when `attached` images of `usedBytes` are in the
 * message and `imagesLeft` (including this one) are being added. What the free
 * slots do not reserve is shared; dividing it by at least three keeps some for
 * images added one at a time.
 */
export function nextImageByteLimit(usedBytes: number, attached: number, imagesLeft: number): number {
  const spare = MAX_ATTACHED_IMAGES_TOTAL_BYTES - usedBytes - (MAX_ATTACHED_IMAGES - attached) * MIN_SENT_IMAGE_BYTES;
  return Math.min(MIN_SENT_IMAGE_BYTES + Math.floor(Math.max(0, spare) / Math.max(imagesLeft, 3)), MAX_SENT_IMAGE_BYTES);
}

/** The real format from the leading bytes (at least 32); browsers only guess from the file name. */
export function sniffImageType(head: Uint8Array): string | null {
  const at = (offset: number, ...bytes: number[]) => bytes.every((byte, index) => head[offset + index] === byte);
  const text = (offset: number, value: string) => at(offset, ...Array.from(value, (char) => char.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (text(0, "GIF87a") || text(0, "GIF89a")) return "image/gif";
  if (text(0, "RIFF") && text(8, "WEBP")) return "image/webp";
  // "BM" alone also starts ordinary text; require a known DIB header size as well.
  if (text(0, "BM") && at(15, 0, 0, 0) && [12, 40, 52, 56, 64, 108, 124].includes(head[14])) return "image/bmp";
  if (at(0, 0x49, 0x49, 0x2a, 0) || at(0, 0x4d, 0x4d, 0, 0x2a)) return "image/tiff";
  if (at(0, 0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a)) return "image/jxl";
  if (text(4, "ftyp")) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "heif"].includes(brand)) return "image/heic";
  }
  return null;
}

function isBase64DataChar(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2b
    || code === 0x2f;
}

export function getBase64DecodedByteLength(data: string): number | null {
  if (!data || data.length % 4 !== 0) return null;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const dataEnd = data.length - padding;
  for (let index = 0; index < dataEnd; index += 1) {
    if (!isBase64DataChar(data.charCodeAt(index))) return null;
  }
  for (let index = dataEnd; index < data.length; index += 1) {
    if (data[index] !== "=") return null;
  }
  return (data.length / 4) * 3 - padding;
}

/** Decoded size of well-formed base64, without scanning it. */
function base64ByteLength(data: string): number {
  return (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

export function totalImageBytes(images: readonly Base64ImageAttachment[]): number {
  return images.reduce((total, image) => total + base64ByteLength(image.data), 0);
}

export function isBase64ImageWithinLimits(value: unknown): value is Base64ImageAttachment {
  if (!value || typeof value !== "object") return false;
  const image = value as Partial<Base64ImageAttachment>;
  if (typeof image.data !== "string" || typeof image.mimeType !== "string" || !image.mimeType.startsWith("image/")) {
    return false;
  }
  const bytes = getBase64DecodedByteLength(image.data);
  return bytes !== null && bytes <= MAX_ATTACHED_IMAGE_BYTES;
}

/** Return an API-safe error for prompt, steering, and follow-up image arrays. */
export function validateAgentImages(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return "images must be an array";
  if (value.length > MAX_ATTACHED_IMAGES) {
    return `A message can include at most ${MAX_ATTACHED_IMAGES} images`;
  }
  for (const image of value) {
    if (!image || typeof image !== "object" || (image as { type?: unknown }).type !== "image") {
      return "Each attachment must be an image";
    }
    if (!isBase64ImageWithinLimits(image)) {
      return `Each image must be valid base64 image data of ${MAX_ATTACHED_IMAGE_BYTES / (1024 * 1024)}MB or smaller`;
    }
  }
  if (totalImageBytes(value) > MAX_ATTACHED_IMAGES_TOTAL_BYTES) {
    return `A message's images must total ${MAX_ATTACHED_IMAGES_TOTAL_BYTES / (1024 * 1024)}MB or less`;
  }
  return null;
}

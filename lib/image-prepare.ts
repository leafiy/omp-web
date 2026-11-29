/** Browser-only: turns a picked, dropped or pasted image into one every engine accepts. */
import { getImageMime } from "./file-types";
import { NATIVE_IMAGE_MIME_TYPES, sniffImageType, type Base64ImageAttachment } from "./image-attachments";

// Beyond 20 images in a request, earlier turns included, the Claude API rejects
// any image over 3000px. Models downscale below that anyway.
const MAX_EDGE = 3000;
// Safari's canvas limit (4096 × 4096).
const MAX_CANVAS_PIXELS = 4096 * 4096;
// Vectors carry no useful pixel size; icons would otherwise arrive unreadably small.
const MIN_VECTOR_EDGE = 1024;
const MIN_EDGE = 64;
const PNG = "image/png";
const JPEG = "image/jpeg";

/** Image type of a file, or null for an ordinary file. Rejects when the file cannot be read. */
export async function detectImageType(file: File): Promise<string | null> {
  const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  return sniffImageType(head) ?? getImageMime(file.name) ?? (file.type.startsWith("image/") ? file.type : null);
}

async function decode(blob: Blob): Promise<{ image: HTMLImageElement; release: () => void } | null> {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    if (image.naturalWidth && image.naturalHeight) return { image, release: () => URL.revokeObjectURL(url) };
  } catch { /* Not an image this browser can decode. */ }
  URL.revokeObjectURL(url);
  return null;
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.onabort = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(blob);
  });
}

function encode(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    // A browser that lacks an encoder silently answers with PNG instead.
    try { canvas.toBlob((blob) => resolve(blob?.type === type ? blob : null), type, quality); }
    catch { resolve(null); }
  });
}

/**
 * The image unchanged when engines take it as is, otherwise converted and shrunk
 * to `maxBytes` (animations keep their first frame). Null: this browser cannot
 * decode it, e.g. HEIC or TIFF in Chrome.
 */
export async function prepareImage(file: Blob, type: string, maxBytes: number): Promise<Base64ImageAttachment | null> {
  const decoded = await decode(new Blob([file], { type }));
  if (!decoded) return null;
  try {
    const { image } = decoded;
    const { naturalWidth: width, naturalHeight: height } = image;
    const edge = Math.max(width, height);
    if (NATIVE_IMAGE_MIME_TYPES.includes(type) && file.size <= maxBytes && edge <= MAX_EDGE) {
      return { data: await readBase64(file), mimeType: type };
    }
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return null;
    const enlarge = type === "image/svg+xml" ? Math.max(1, MIN_VECTOR_EDGE / edge) : 1;
    let scale = Math.min(enlarge, MAX_EDGE / edge, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
    for (; edge * scale >= Math.min(edge, MIN_EDGE); scale *= 0.75) {
      canvas.width = Math.max(1, Math.floor(width * scale));
      canvas.height = Math.max(1, Math.floor(height * scale));
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      // Lossless first, except for photos, which only grow as PNG.
      let blob = type === JPEG ? null : await encode(canvas, PNG);
      if (!blob || blob.size > maxBytes) blob = await encode(canvas, "image/webp", 0.9);
      if (!blob || blob.size > maxBytes) {
        // JPEG has no transparency; it would turn black.
        context.globalCompositeOperation = "destination-over";
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        blob = await encode(canvas, JPEG, 0.85);
      }
      // Resizing the canvas for the next attempt also resets its drawing state.
      if (blob && blob.size <= maxBytes) return { data: await readBase64(blob), mimeType: blob.type };
    }
    return null;
  } finally {
    decoded.release();
  }
}

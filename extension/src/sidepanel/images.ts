import { MAX_IMAGE_BASE64_BYTES, type BrowserImage } from "../shared/types";

/** Longest side sent to Claude; larger images are downscaled (it resizes them anyway). */
const MAX_SIDE = 1568;

/** Image files out of a clipboard/drop/input file list. */
export const imageFiles = (files: Iterable<File> | null | undefined): File[] =>
  [...(files ?? [])].filter((f) => f.type.startsWith("image/"));

/**
 * Re-encodes a file as PNG/JPEG (the formats the server accepts), downscaled so
 * the payload stays under the API limit. PNG stays PNG; the rest becomes JPEG.
 */
export async function toBrowserImage(file: File): Promise<BrowserImage> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available");
  const png = file.type === "image/png";
  if (!png) {
    ctx.fillStyle = "#fff"; // JPEG has no alpha
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  let mimeType: BrowserImage["mimeType"] = png ? "image/png" : "image/jpeg";
  let data = dataOf(canvas, mimeType);
  // Large PNGs (screenshots) can exceed the limit: fall back to JPEG.
  if (data.length > MAX_IMAGE_BASE64_BYTES) {
    mimeType = "image/jpeg";
    data = dataOf(canvas, mimeType, 0.85);
  }
  if (data.length > MAX_IMAGE_BASE64_BYTES) throw new Error(`${file.name || "Image"} is too large`);
  return { data, mimeType };
}

const dataOf = (canvas: HTMLCanvasElement, type: string, quality?: number): string =>
  canvas.toDataURL(type, quality).split(",")[1] ?? "";

export const imageSrc = (image: BrowserImage): string =>
  `data:${image.mimeType};base64,${image.data}`;

// Real capture of the tab (chrome.tabs.captureVisibleTab), not a rendered
// approximation: it includes iframes, canvas, video and native overlays.

import { CHANNEL } from "../shared/protocol";
import type { RectValue } from "../shared/protocol";
import type { BrowserOutput } from "../shared/types";
import { askFrame, frameOf, listFrames } from "./frames";

const QUALITY = 80;
const JPEG_MIME = "image/jpeg";
/** Crops thinner than this (device px) are treated as not visible. */
const MIN_CROP_PX = 2;
const BASE64_CHUNK = 8192;

export async function captureTab(tabId: number, ref?: string): Promise<BrowserOutput> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error("The tab is not active; activate it to capture it.");

  const dataUrl = await chrome.tabs
    .captureVisibleTab(tab.windowId, { format: "jpeg", quality: QUALITY })
    .catch(async (err: unknown) => {
      // captureVisibleTab requires activeTab (granted when opening the panel from the
      // extension icon) or <all_urls>. Report what is granted to make this diagnosable.
      const allUrls = await chrome.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false);
      throw new Error(
        `Could not capture the tab (${String(err)}). tab=${tab.url ?? "?"}, <all_urls> granted=${allUrls}. Allow screenshots in the panel settings (⚙), or click the extension icon on that tab and retry.`,
      );
    });

  if (!ref) return viewportCapture(`Viewport capture of ${tab.url ?? "the tab"}.`, dataUrl);

  const frames = await listFrames(tabId);
  const frame = frameOf(frames, ref);
  const { rect, dpr, exact } = await askFrame<RectValue>({ tabId, frameId: frame.frameId }, {
    channel: CHANNEL,
    type: "rect",
    ref,
  });

  if (!exact)
    return viewportCapture(
      `Viewport capture (element ${ref} is in a cross-origin iframe and its box cannot be cropped).`,
      dataUrl,
    );

  const cropped = await crop({ dataUrl, rect, dpr });
  if (!cropped)
    return viewportCapture(`Viewport capture (${ref} is outside the visible area; scroll and retry).`, dataUrl);
  return {
    text: `Capture of element ${ref}:${Math.round(rect.width)}×${Math.round(rect.height)}px CSS.`,
    image: { data: cropped, mimeType: JPEG_MIME },
  };
}

function viewportCapture(text: string, dataUrl: string): BrowserOutput {
  return { text, image: { data: base64Of(dataUrl), mimeType: JPEG_MIME } };
}

interface CropParams {
  dataUrl: string;
  rect: RectValue["rect"];
  /** Device pixel ratio: converts the CSS-pixel rect to capture pixels. */
  dpr: number;
}

/** Crops the element's box. Returns null if nothing visible remains. */
async function crop({ dataUrl, rect, dpr }: CropParams): Promise<string | null> {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const x = clamp(Math.round(rect.x * dpr), bitmap.width);
  const y = clamp(Math.round(rect.y * dpr), bitmap.height);
  const width = clamp(Math.round(rect.width * dpr), bitmap.width - x);
  const height = clamp(Math.round(rect.height * dpr), bitmap.height - y);
  if (width < MIN_CROP_PX || height < MIN_CROP_PX) return null;

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: JPEG_MIME, quality: QUALITY / 100 });
  return toBase64(await blob.arrayBuffer());
}

/** Limits `value` to [0, max]. */
function clamp(value: number, max: number): number {
  return Math.min(Math.max(value, 0), Math.max(0, max));
}

function base64Of(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

/** btoa in chunks: passing the whole image to String.fromCharCode overflows the stack. */
function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

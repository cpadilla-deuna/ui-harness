// In-page screenshot (no CDP) using html-to-image: current viewport or an
// element. Excludes the harness panel.

import { findByRef, ROOT_ATTR } from "../browser/snapshot";
import type { BrowserImage } from "../../shared/types";
import { withoutCapture } from "./state";

const MAX_WIDTH = 1280;
const MAX_BYTES = 1_200_000;
const QUALITIES = [0.8, 0.6, 0.4];
/** Base64 encodes 3 bytes in 4 characters. */
const BASE64_RATIO = 0.75;

export async function screenshot(ref?: string): Promise<{ text: string; image: BrowserImage }> {
  const { toCanvas } = await import("html-to-image");
  const target = ref ? findByRef(ref) : document.body;
  const rect = ref ? target.getBoundingClientRect() : null;
  const width = Math.ceil(rect?.width ?? innerWidth);
  const height = Math.ceil(rect?.height ?? innerHeight);
  if (!width || !height) throw new Error(`${ref ?? "The page"} has size 0; nothing to capture.`);

  const pixelRatio = Math.min(devicePixelRatio || 1, MAX_WIDTH / width);
  const base = {
    width,
    height,
    pixelRatio,
    backgroundColor: backgroundOf(target),
    filter: (node: HTMLElement) => !(node instanceof Element && node.hasAttribute(ROOT_ATTR)),
    // Viewport: shift the body so the capture shows what the user sees.
    style: ref ? undefined : { transform: `translate(${-scrollX}px, ${-scrollY}px)`, transformOrigin: "0 0" },
    // Cross-origin fonts/images may fail; a partial capture is better than none.
    imagePlaceholder: TRANSPARENT_PIXEL,
    cacheBust: false,
  };

  // Rasterize once (cloning the DOM and inlining fonts/images is the expensive
  // part) and re-encode at lower quality until under MAX_BYTES.
  const canvas = await withoutCapture(() => toCanvas(target, base));
  let dataUrl = "";
  for (const quality of QUALITIES) {
    dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (dataUrl.length * BASE64_RATIO <= MAX_BYTES) break;
  }
  const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const what = ref ? `element ${ref}` : `viewport (scroll ${Math.round(scrollX)},${Math.round(scrollY)})`;
  return {
    text: `Screenshot of ${what}: ${width}×${height}px CSS. Approximate in-page rendering: iframes, cross-origin canvas, some fonts, and the live state of checkboxes/inputs may not be reflected (confirm with snapshot).`,
    image: { data, mimeType: "image/jpeg" },
  };
}

function backgroundOf(el: HTMLElement): string {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const bg = getComputedStyle(node).backgroundColor;
    if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
  }
  return getComputedStyle(document.documentElement).backgroundColor || "#ffffff";
}

const TRANSPARENT_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

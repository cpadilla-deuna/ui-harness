// JS stacks: capture, parsing (Chrome/Firefox/Safari), filtering to app frames
// (without node_modules or the harness itself) and short formatting.

import { resolvePosition } from "./sourcemap";

export type Frame = { fn: string; url: string; line: number; col: number };

/**
 * Directory the harness bundle is served from; its frames belong to the harness.
 * It is taken from the stack and not `import.meta.url` because this module is also
 * bundled as a classic content script (IIFE), where `import.meta` does not exist.
 */
const HARNESS_DIR = safeUrl("..", selfUrl());

/** URL of the script currently running this module. */
function selfUrl(): string {
  const stack = new Error().stack ?? "";
  return /((?:https?|file|chrome-extension|moz-extension):\/\/[^\s):]+)/.exec(stack)?.[1] ?? "";
}

const LIBRARY_MARKERS = [
  "/node_modules/",
  "/.vite/deps/",
  "/@vite/",
  "/@react-refresh",
  "/@id/",
  "react-dom",
  "react_dom",
  "scheduler",
  "chrome-extension://",
  "moz-extension://",
];

const CHROME_FRAME = /^\s*at (?:(?:async )?(.*?) \()?(.*?):(\d+):(\d+)\)?$/;
const FIREFOX_FRAME = /^\s*(.*?)@(.*?):(\d+):(\d+)$/;

export function captureStack(): Frame[] {
  return parseStack(new Error().stack ?? "");
}

export function parseStack(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const m = CHROME_FRAME.exec(line) ?? FIREFOX_FRAME.exec(line);
    if (!m) continue;
    const [, fn = "", url = "", l = "0", c = "0"] = m;
    frames.push({ fn: cleanFn(fn), url, line: Number(l), col: Number(c) });
  }
  return frames;
}

function cleanFn(fn: string): string {
  return fn.replace(/^Object\./, "") || "(anonymous)";
}

function isHarnessFrame(frame: Frame): boolean {
  return HARNESS_DIR !== "" && frame.url.startsWith(HARNESS_DIR);
}

function isAppFrame(frame: Frame): boolean {
  if (!frame.url || !/^(https?|file):/.test(frame.url)) return false;
  if (isHarnessFrame(frame)) return false;
  return !LIBRARY_MARKERS.some((m) => frame.url.includes(m));
}

/** App frames (without harness/libraries), innermost first. */
export function appFrames(frames: Frame[], max = 6): Frame[] {
  return frames.filter(isAppFrame).slice(0, max);
}

/** Resolves frames to their original source via source maps (best-effort). */
export async function resolveFrames(frames: Frame[]): Promise<Frame[]> {
  return Promise.all(
    frames.map(async (f) => {
      const pos = await resolvePosition(f).catch(() => null);
      return pos ? { ...f, url: pos.source, line: pos.line, col: pos.col } : f;
    }),
  );
}

export function formatFrame(f: Frame): string {
  return `${f.fn} (${shortPath(f.url)}:${f.line})`;
}

/** "fnA (src/a.ts:1) ← fnB (src/b.ts:2)" — from the innermost call to the outermost. */
export function formatFrames(frames: Frame[]): string {
  return frames.map(formatFrame).join(" ← ");
}

/** URL → readable path: no origin, no /@fs, no HMR query. */
export function shortPath(url: string): string {
  let path = url;
  try {
    const u = new URL(url);
    path = u.origin === location.origin || u.protocol === "file:" ? u.pathname : `${u.host}${u.pathname}`;
  } catch {
    // Not an absolute URL (e.g. a source map path): left as-is.
  }
  return path.replace(/^\/@fs/, "").replace(/\?.*$/, "");
}

function safeUrl(path: string, base: string): string {
  try {
    return new URL(path, base).href;
  } catch {
    return "";
  }
}

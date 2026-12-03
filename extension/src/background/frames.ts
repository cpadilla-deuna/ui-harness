// Frame registry for a tab and request dispatch to a specific frame.
//
// Each document (main page and iframes) has its own harness and its own id
// prefix: the refs `e4`/`r12` of the main frame have no prefix, while those of an
// iframe do (`fa7ke4`). That is why a ref is enough to know which frame the call
// must be sent to.

import { framePrefixOf } from "../harness/devtools/frame";
import { CHANNEL, type FrameInfo, type FrameReply, type FrameRequest } from "../shared/protocol";

export type Frame = FrameInfo & { frameId: number };

/** Frames change on navigation; the TTL avoids describing them on every call. */
const TTL_MS = 2_000;
const cache = new Map<number, { at: number; frames: Frame[] }>();

export function invalidate(tabId?: number): void {
  if (tabId === undefined) {
    cache.clear();
    return;
  }
  cache.delete(tabId);
}

/** Tab frames that respond (the ones with the harness injected). */
export async function listFrames(tabId: number): Promise<Frame[]> {
  const hit = cache.get(tabId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.frames;
  return discoverFrames(tabId);
}

/** Same as `listFrames` but ignores the cache and refreshes it. */
export async function discoverFrames(tabId: number): Promise<Frame[]> {
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  const ids = all?.map((f) => f.frameId) ?? [0];
  const described = await Promise.all(
    ids.map(async (frameId): Promise<Frame | null> => {
      try {
        const info = await askFrame<FrameInfo>({ tabId, frameId }, { channel: CHANNEL, type: "describe" });
        return { frameId, ...info };
      } catch {
        // Frame without harness (another extension, about:blank, PDF…): not used.
        return null;
      }
    }),
  );

  const frames = described.filter((f): f is Frame => f !== null).sort((a, b) => a.frameId - b.frameId);
  if (frames.length === 0) throw new Error(noHarnessError());
  cache.set(tabId, { at: Date.now(), frames });
  return frames;
}

export function mainFrame(frames: Frame[]): Frame {
  return frames.find((f) => f.prefix === "") ?? (frames[0] as Frame);
}

/** Frame that a ref/id belongs to (`fa7ke12` → the iframe `fa7k`). */
export function frameOf(frames: Frame[], id: unknown): Frame {
  const prefix = typeof id === "string" ? framePrefixOf(id) : "";
  if (!prefix) return mainFrame(frames);
  const frame = frames.find((f) => f.prefix === prefix);
  if (!frame) throw new Error(`The frame ${prefix} no longer exists in the tab; call snapshot again.`);
  return frame;
}

export function frameLabel(frame: Frame): string {
  const who = frame.prefix ? `frame ${frame.prefix}` : "main frame";
  return `=== ${who} · ${frame.url} ===`;
}

export interface FrameTarget {
  tabId: number;
  frameId: number;
}

/** Sends a request to the frame and unwraps its reply. */
export async function askFrame<T>({ tabId, frameId }: FrameTarget, request: FrameRequest): Promise<T> {
  let reply: FrameReply<T> | undefined;
  try {
    reply = (await chrome.tabs.sendMessage(tabId, request, { frameId })) as FrameReply<T> | undefined;
  } catch {
    throw new Error(noHarnessError());
  }
  if (!reply) throw new Error(noHarnessError());
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

function noHarnessError(): string {
  return "The harness is not on this page. Open an allowed URL (localhost by default) or add its origin from the panel, and reload the tab.";
}

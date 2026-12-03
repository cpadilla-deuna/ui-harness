// Messages between the three parts of the extension:
//
//   side panel ──chrome.runtime──> service worker ──chrome.tabs──> bridge (ISOLATED)
//                                                   bridge ──postMessage──> harness (MAIN)
//
// The harness (src/harness/) lives in the MAIN world of each frame: that is where
// the page's `fetch`, the React fibers and the real DOM are.

import type { PickedElement } from "../harness/devtools/picker";
import type { BrowserImage, BrowserTool, ToolInput } from "./types";

/** Own marker to ignore messages from the page or other extensions. */
export const CHANNEL = "uih";

// ---------- side panel → service worker ----------

export type PanelRequest =
  | { channel: typeof CHANNEL; type: "tool"; tabId: number; tool: BrowserTool; args: ToolInput }
  | { channel: typeof CHANNEL; type: "pick"; tabId: number }
  | { channel: typeof CHANNEL; type: "trace-start"; tabId: number }
  | { channel: typeof CHANNEL; type: "trace-stop"; tabId: number; id: string }
  | { channel: typeof CHANNEL; type: "origins"; origins: string[] };

export type PanelReply<T> = { ok: true; value: T } | { ok: false; error: string };

export type ToolValue = { text: string; image?: BrowserImage };
export type TraceValue = { id: string; events: number };

// ---------- service worker → frame ----------

export type FrameRequest =
  | { channel: typeof CHANNEL; type: "describe" }
  | { channel: typeof CHANNEL; type: "call"; tool: BrowserTool; args: ToolInput }
  | { channel: typeof CHANNEL; type: "pick" }
  | { channel: typeof CHANNEL; type: "cancel-pick" }
  | { channel: typeof CHANNEL; type: "rect"; ref: string }
  | { channel: typeof CHANNEL; type: "configure"; redactKeys: string[] }
  | { channel: typeof CHANNEL; type: "trace-start" }
  | { channel: typeof CHANNEL; type: "trace-stop"; id: string };

export type FrameReply<T = unknown> = { ok: true; value: T } | { ok: false; error: string };

/** What `describe` returns: the identity of that frame's document. */
export type FrameInfo = { prefix: string; url: string; title: string };

/** Box of an element in the tab's viewport coordinates. */
export type RectValue = {
  rect: { x: number; y: number; width: number; height: number };
  dpr: number;
  /** false if the frame is cross-origin and its offset could not be added. */
  exact: boolean;
};

export type PickValue = PickedElement | null;

// ---------- bridge (ISOLATED) ↔ harness (MAIN) ----------

export type BridgeMessage =
  | { channel: typeof CHANNEL; dir: "to-main"; id: number; request: FrameRequest }
  | { channel: typeof CHANNEL; dir: "from-main"; id: number; reply: FrameReply }
  | { channel: typeof CHANNEL; dir: "ping" }
  | { channel: typeof CHANNEL; dir: "ready" };

export function isChannelMessage(value: unknown): value is { channel: string } {
  return typeof value === "object" && value !== null && (value as { channel?: unknown }).channel === CHANNEL;
}

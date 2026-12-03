// Tool router: decides whether a Claude call is resolved in one frame, in all
// frames (aggregating their output), or at tab level.

import { lookup } from "../shared/dispatch";
import { errorMessage } from "../shared/errors";
import { CHANNEL, type PickValue, type TraceValue } from "../shared/protocol";
import type { BrowserOutput, BrowserTool, ToolInput } from "../shared/types";
import { captureTab } from "./capture";
import {
  askFrame,
  discoverFrames,
  frameLabel,
  frameOf,
  invalidate,
  listFrames,
  mainFrame,
  type Frame,
} from "./frames";

/** Read tools whose output is merged from all frames. */
const AGGREGATED = new Set<BrowserTool>(["snapshot", "network_requests", "console_logs", "storage"]);
/** Tools whose routing argument is `id` instead of `ref`. */
const BY_ID = new Set<BrowserTool>(["network_request", "trace_stop", "trace_get"]);

const LOAD_TIMEOUT_MS = 15_000;
const MAX_FRAME_CHARS = 8_000;
const SNAPSHOT_ATTEMPTS = 6;
const SNAPSHOT_RETRY_MS = 400;

/** A tool invocation against a tab. */
export interface ToolCall {
  tabId: number;
  tool: BrowserTool;
  args: ToolInput;
}

type ToolRunner = (call: ToolCall) => Promise<BrowserOutput>;

/** Tools resolved at tab level, without entering any frame. */
const TAB_TOOLS: Partial<Record<BrowserTool, ToolRunner>> = {
  frames: ({ tabId }) => framesReport(tabId),
  navigate: ({ tabId, args }) => navigate(tabId, args),
  reload: ({ tabId }) => reload(tabId),
  screenshot: ({ tabId, args }) => captureTab(tabId, str(args.ref)),
};

/** Tools that go to every frame when they carry no routing argument. */
const FAN_OUT_WITHOUT_ARG: Partial<Record<BrowserTool, { arg: string; fanOut: ToolRunner }>> = {
  wait_for: { arg: "ref", fanOut: raceFrames },
  trace_get: { arg: "id", fanOut: aggregate },
};

export async function runTool(call: ToolCall): Promise<BrowserOutput> {
  const { tabId, tool, args } = call;

  const tabTool = lookup(TAB_TOOLS, tool);
  if (tabTool) return tabTool(call);

  const unrouted = lookup(FAN_OUT_WITHOUT_ARG, tool);
  if (unrouted && !args[unrouted.arg]) return unrouted.fanOut(call);

  if (AGGREGATED.has(tool)) return aggregate(call);

  const frames = await listFrames(tabId);
  const frame = frameOf(frames, routingId(tool, args));
  const out = await callFrame(call, frame);
  return frames.length > 1 ? withFrameLabel(frame, out) : out;
}

/** Ref/id that says which frame the tool runs in. */
function routingId(tool: BrowserTool, args: ToolInput): unknown {
  if (BY_ID.has(tool)) return args.id;
  // evaluate receives no ref: it is inferred from the first $ref("…")/$fiber("…") in the code.
  if (tool === "evaluate") return /\$(?:ref|fiber)\(\s*["'`]([^"'`]+)/.exec(String(args.code ?? ""))?.[1];
  return args.ref;
}

function callFrame({ tabId, tool, args }: ToolCall, frame: Frame): Promise<BrowserOutput> {
  return askFrame<BrowserOutput>({ tabId, frameId: frame.frameId }, { channel: CHANNEL, type: "call", tool, args });
}

/** Prefixes the output with the frame header; the main frame needs none. */
function withFrameLabel(frame: Frame, out: BrowserOutput): BrowserOutput {
  if (!frame.prefix) return out;
  return { ...out, text: `${frameLabel(frame)}\n${out.text}` };
}

/** Same tool on all frames, with a header per frame. */
async function aggregate(call: ToolCall): Promise<BrowserOutput> {
  const frames = await listFrames(call.tabId);
  const parts = await Promise.all(
    frames.map(async (frame) => {
      try {
        const out = await callFrame(call, frame);
        return { frame, text: out.text };
      } catch (err) {
        return { frame, text: `(no response: ${errorMessage(err)})` };
      }
    }),
  );

  if (parts.length === 1) return { text: parts[0]?.text ?? "" };

  const children = frames.filter((f) => f.prefix);
  return {
    text: parts
      .map(({ frame, text }) => {
        const body = frame.prefix ? clip(text) : linkFrames({ text, baseUrl: frame.url, children });
        return `${frameLabel(frame)}\n${body}`;
      })
      .join("\n\n"),
  };
}

interface LinkFramesParams {
  text: string;
  baseUrl: string;
  children: Frame[];
}

/** Tags each `iframe … src="…"` in the snapshot with the prefix of the frame that occupies it. */
function linkFrames({ text, baseUrl, children }: LinkFramesParams): string {
  if (children.length === 0) return text;
  // The replace callback signature is dictated by String.prototype.replace.
  return text.replace(/^(\s*- iframe .*?src="([^"]+)".*)$/gm, (line, full: string, src: string) => {
    const url = resolveQuietly(src, baseUrl);
    const frame = children.find((f) => f.url === url);
    return frame ? `${full} [frame=${frame.prefix}]` : line;
  });
}

function resolveQuietly(path: string, base: string): string | null {
  try {
    return new URL(path, base).href;
  } catch {
    return null;
  }
}

/** For wait_for without ref: the first frame where the condition is met wins. */
async function raceFrames(call: ToolCall): Promise<BrowserOutput> {
  const frames = await listFrames(call.tabId);
  const attempts = frames.map((frame) =>
    callFrame(call, frame).then(
      (out) => ({ frame, out }),
      (err: unknown) => Promise.reject(new Error(`${frame.prefix || "main"}: ${errorMessage(err)}`)),
    ),
  );
  try {
    const { frame, out } = await Promise.any(attempts);
    return frames.length === 1 ? out : withFrameLabel(frame, out);
  } catch (err) {
    const causes = err instanceof AggregateError ? err.errors.map(errorMessage) : [errorMessage(err)];
    throw new Error(causes.join(" · "));
  }
}

// ---------- Tab level ----------

async function framesReport(tabId: number): Promise<BrowserOutput> {
  const frames = await discoverFrames(tabId);
  const lines = frames.map((f) => {
    const who = f.prefix ? `prefix ${f.prefix}` : "main (ids without prefix)";
    return `- ${who} · ${f.title || "(no title)"} · ${f.url}`;
  });
  return {
    text: [
      `Frames in the tab with harness (${frames.length}):`,
      ...lines,
      "",
      "The refs and ids of each frame carry its prefix (fa7ke12 → frame fa7k): pass them as-is and the tool runs there.",
    ].join("\n"),
  };
}

async function navigate(tabId: number, args: ToolInput): Promise<BrowserOutput> {
  const tab = await chrome.tabs.get(tabId);
  const url = resolveUrl(String(args.path ?? "/"), tab.url);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Only http(s) URLs are allowed for navigation.");

  await chrome.tabs.update(tabId, { url: url.href });
  await waitForLoad(tabId);
  return withSnapshot(tabId, `Navigated to ${url.href}.`);
}

async function reload(tabId: number): Promise<BrowserOutput> {
  await chrome.tabs.reload(tabId);
  await waitForLoad(tabId);
  return withSnapshot(tabId, "Tab reloaded.");
}

function resolveUrl(path: string, base?: string): URL {
  try {
    return new URL(path, base);
  } catch {
    throw new Error(`Invalid URL: ${path}`);
  }
}

function waitForLoad(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const timer = setTimeout(finish, LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

/** After navigation the harnesses are re-injected: retried until they respond. */
async function withSnapshot(tabId: number, summary: string): Promise<BrowserOutput> {
  invalidate(tabId);
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    try {
      const snapshot = await aggregate({ tabId, tool: "snapshot", args: {} });
      return { text: `${summary}\n\n${snapshot.text}` };
    } catch {
      // The page is still loading and its harness is not up yet: retry.
      await delay(SNAPSHOT_RETRY_MS);
    }
  }
  return { text: `${summary}\n(no snapshot: the page did not respond; try snapshot again)` };
}

// ---------- Panel actions (not Claude tools) ----------

/** Element picker across all frames: the first one that picks something wins. */
export async function pickElement(tabId: number): Promise<PickValue> {
  const frames = await listFrames(tabId);
  const cancel = () => {
    for (const frame of frames)
      void askFrame({ tabId, frameId: frame.frameId }, { channel: CHANNEL, type: "cancel-pick" }).catch(() => {});
  };

  return new Promise<PickValue>((resolve) => {
    let pending = frames.length;
    let settled = false;

    for (const frame of frames) {
      askFrame<PickValue>({ tabId, frameId: frame.frameId }, { channel: CHANNEL, type: "pick" })
        .catch(() => null)
        .then((picked) => {
          if (settled) return;
          if (picked) {
            settled = true;
            cancel();
            resolve(picked);
            return;
          }
          if (--pending === 0) resolve(null);
        });
    }
  });
}

export async function startTrace(tabId: number): Promise<TraceValue> {
  const frames = await listFrames(tabId);
  return askFrame<TraceValue>({ tabId, frameId: mainFrame(frames).frameId }, { channel: CHANNEL, type: "trace-start" });
}

export async function stopTrace(tabId: number, id: string): Promise<TraceValue> {
  const frames = await listFrames(tabId);
  return askFrame<TraceValue>({ tabId, frameId: frameOf(frames, id).frameId }, { channel: CHANNEL, type: "trace-stop", id });
}

// ---------- Utilities ----------

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function clip(text: string): string {
  return text.length > MAX_FRAME_CHARS ? `${text.slice(0, MAX_FRAME_CHARS)}\n… (truncated)` : text;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

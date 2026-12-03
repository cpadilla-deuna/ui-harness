// ISOLATED content script: the only point that talks to the service worker and
// forwards to the harness, which lives in the MAIN world of the same frame (that
// is where the page's `fetch`, the React fibers and the DOM the app sees are).

import {
  CHANNEL,
  isChannelMessage,
  type BridgeMessage,
  type FrameReply,
  type FrameRequest,
} from "../shared/protocol";
import { loadSettings, redactKeyList } from "../shared/settings";

/** Below the server bridge timeout (30s). */
const TIMEOUT_MS = 28_000;
/** `describe` is used to discover frames: if there is no harness, fail fast. */
const DESCRIBE_TIMEOUT_MS = 4_000;
const PING_MS = 100;
const READY_TIMEOUT_MS = 5_000;

type Pending = { resolve: (reply: FrameReply) => void; timer: ReturnType<typeof setTimeout> };

const pending = new Map<number, Pending>();
let seq = 0;
let ready = false;

window.addEventListener("message", (event: MessageEvent) => {
  // Only messages from this same document.
  if (event.source !== window) return;
  const data = event.data as BridgeMessage;
  if (!isChannelMessage(data)) return;

  if (data.dir === "ready") {
    ready = true;
    return;
  }
  if (data.dir !== "from-main") return;

  const call = pending.get(data.id);
  if (!call) return;
  pending.delete(data.id);
  clearTimeout(call.timer);
  call.resolve(data.reply);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isChannelMessage(message)) return undefined;
  void toMain(message as FrameRequest).then(sendResponse);
  return true;
});

/** The two content scripts start at document_start with no guaranteed order. */
function whenReady(): Promise<void> {
  if (ready) return Promise.resolve();
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (ready || Date.now() - started > READY_TIMEOUT_MS) return resolve();
      // targetOrigin "*": same window (the MAIN world is the page itself).
      window.postMessage({ channel: CHANNEL, dir: "ping" } satisfies BridgeMessage, "*");
      setTimeout(tick, PING_MS);
    };
    tick();
  });
}

async function toMain(request: FrameRequest): Promise<FrameReply> {
  await whenReady();
  const id = ++seq;
  const timeout = request.type === "describe" ? DESCRIBE_TIMEOUT_MS : TIMEOUT_MS;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: "The page's harness did not respond in time." });
    }, timeout);
    pending.set(id, { resolve, timer });
    window.postMessage({ channel: CHANNEL, dir: "to-main", id, request } satisfies BridgeMessage, "*");
  });
}

// User-configured redaction, as soon as the harness is ready.
void loadSettings().then((settings) =>
  toMain({ channel: CHANNEL, type: "configure", redactKeys: redactKeyList(settings.redactKeys) }),
);

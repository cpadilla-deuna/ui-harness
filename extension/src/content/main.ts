// MAIN content script: the harness inside the page, one per frame.
//
// It is installed at document_start, before the app's code, so it captures from
// the first request. Requests come from the service worker via bridge.ts.

import { executeBrowserCall } from "../harness/browser/execute";
import { findByRef } from "../harness/browser/snapshot";
import { FRAME_PREFIX } from "../harness/devtools/frame";
import { pickElement } from "../harness/devtools/picker";
import { installDevtools } from "../harness/devtools/setup";
import { configure } from "../harness/devtools/state";
import { startTrace, stopTrace } from "../harness/devtools/trace";
import { dispatch, type Handlers } from "../shared/dispatch";
import { errorMessage } from "../shared/errors";
import {
  CHANNEL,
  isChannelMessage,
  type BridgeMessage,
  type FrameReply,
  type FrameRequest,
} from "../shared/protocol";

installDevtools();

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as BridgeMessage;
  if (!isChannelMessage(data)) return;

  if (data.dir === "ping") return announce();
  if (data.dir !== "to-main") return;

  void handle(data.request).then(
    (value) => reply(data.id, { ok: true, value }),
    (err: unknown) => reply(data.id, { ok: false, error: errorMessage(err) }),
  );
});

announce();

const FRAME_HANDLERS: Handlers<FrameRequest, unknown> = {
  describe: () => ({ prefix: FRAME_PREFIX, url: location.href, title: document.title }),
  // No `actions`: they are declared by the app that embeds the harness, not by the extension.
  call: ({ tool, args }) => executeBrowserCall({ tool, args, actions: {} }),
  pick: () => pickElement(),
  "cancel-pick": () => {
    // The picker is cancelled with Escape.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return null;
  },
  rect: ({ ref }) => rectOf(ref),
  configure: ({ redactKeys }) => {
    configure({ redact: { keys: redactKeys } });
    return null;
  },
  "trace-start": () => traceSummary(startTrace("user recording")),
  "trace-stop": ({ id }) => traceSummary(stopTrace(id, "stopped by the user")),
};

async function handle(request: FrameRequest): Promise<unknown> {
  return dispatch(FRAME_HANDLERS, request);
}

function traceSummary(trace: { id: string; events: unknown[] }): { id: string; events: number } {
  return { id: trace.id, events: trace.events.length };
}

/** Element box in the tab's viewport coordinates (to crop the capture). */
function rectOf(ref: string) {
  const { x, y, width, height } = findByRef(ref).getBoundingClientRect();
  const offset = frameOffset();
  return {
    rect: { x: x + offset.x, y: y + offset.y, width, height },
    dpr: window.devicePixelRatio || 1,
    exact: offset.exact,
  };
}

/** Adds the position of the ancestor iframes; not possible if they are cross-origin. */
function frameOffset(): { x: number; y: number; exact: boolean } {
  let x = 0;
  let y = 0;
  try {
    let win: Window = window;
    while (win !== win.top) {
      const frame = win.frameElement;
      if (!frame) return { x, y, exact: false };
      const rect = frame.getBoundingClientRect();
      x += rect.x;
      y += rect.y;
      win = win.parent;
    }
  } catch {
    return { x, y, exact: false };
  }
  return { x, y, exact: true };
}

function announce(): void {
  window.postMessage({ channel: CHANNEL, dir: "ready" } satisfies BridgeMessage, "*");
}

function reply(id: number, value: FrameReply): void {
  window.postMessage({ channel: CHANNEL, dir: "from-main", id, reply: value } satisfies BridgeMessage, "*");
}

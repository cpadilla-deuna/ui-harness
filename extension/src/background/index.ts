// Service worker: router between the side panel and the tab's frames.
//
// It does not talk to the session server (the panel does that over SSE); here it
// only resolves "this tool, in which frame or at tab level".

import { dispatch, type Handlers } from "../shared/dispatch";
import { errorMessage } from "../shared/errors";
import { isChannelMessage, type PanelRequest } from "../shared/protocol";
import { discoverFrames, invalidate, listFrames } from "./frames";
import { syncOrigins } from "./origins";
import { pickElement, runTool, startTrace, stopTrace } from "./tools";

// The toolbar icon opens the panel.
// Best effort: without this the icon simply does not open the panel.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(() => void syncOrigins());
chrome.runtime.onStartup.addListener(() => void syncOrigins());

// On navigation the frames (and their prefixes) change: the cache is discarded.
chrome.webNavigation.onCommitted.addListener(({ tabId }) => invalidate(tabId));
chrome.tabs.onRemoved.addListener((tabId) => invalidate(tabId));

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isChannelMessage(message)) return undefined;
  handle(message as PanelRequest).then(
    (value) => sendResponse({ ok: true, value }),
    (err: unknown) => sendResponse({ ok: false, error: errorMessage(err) }),
  );
  // true: the response is asynchronous.
  return true;
});

// Access to the tools from the service worker console (to debug the
// extension: `uih.runTool({ tabId, tool: "snapshot", args: {} })`).
Object.assign(globalThis, { uih: { runTool, listFrames, discoverFrames, pickElement, startTrace, stopTrace } });

const PANEL_HANDLERS: Handlers<PanelRequest, Promise<unknown>> = {
  tool: ({ tabId, tool, args }) => runTool({ tabId, tool, args }),
  pick: ({ tabId }) => pickElement(tabId),
  "trace-start": ({ tabId }) => startTrace(tabId),
  "trace-stop": ({ tabId, id }) => stopTrace(tabId, id),
  origins: ({ origins }) => syncOrigins(origins),
};

async function handle(message: PanelRequest): Promise<unknown> {
  return dispatch(PANEL_HANDLERS, message);
}

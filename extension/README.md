# Claude UI Harness · Chrome extension

The chat lives in Chrome's side panel and Claude operates and debugs **the entire
tab**, including iframes (cross-origin too), without touching the app's code or
deploying anything.

| | |
|---|---|
| What it sees | the entire tab, one harness per frame |
| iframes | operated and debugged (prefixed refs) |
| Captures from | `document_start` of each document |
| Navigation | real load, any URL, `reload` |
| Screenshot | real tab capture |
| Installation | load the extension once |

## Getting started

To use it in another project, see the root [README](../README.md) (install from a release
tag + `bunx ui-harness`). What follows is for developing this repo.

```bash
bun install
bun run build:ext        # generates extension/dist
bun run index.tsx /path/to/app-repo   # sessions server on 127.0.0.1:11000+
```

1. `chrome://extensions` → **Developer mode** → **Load unpacked** → `extension/dist`.
2. Open your app (by default only `localhost` / `127.0.0.1`) and click the extension
   icon: the panel with the chat opens.
3. In ⚙ → **Available servers**: **Search** probes ports 11000-11019 and lists every
   running instance with the directory it serves (and its branch). Clicking one selects
   it, and Claude's repo is that instance's own cwd. The URL and the **cwd** can still
   be typed by hand.
4. For an origin that is not localhost (staging), ⚙ → **Enable this site**: it requests
   permission for that origin, registers the content scripts and reloads the tab.

After changing the extension code: `bun run build:ext` and «reload» in
`chrome://extensions` (content scripts also need the tab reloaded).

## Architecture

```
side panel (React)          service worker              each tab frame
  chat + SSE  ──runtime──►  tool router ──►            bridge (ISOLATED)
  ▲                          frames, tab, capture         │ postMessage
  │ HTTP + SSE                                            ▼
sessions server (bun run index.tsx) ──► `claude` process (Agent SDK)
                                                        harness (MAIN)
                                                        src/harness/*
```

- **MAIN world**: the `src/harness/` code (devtools + `executeBrowserCall`) is injected
  at `document_start` in each frame. That is where the page's `fetch`, the React fibers
  and the real DOM live.
- **ISOLATED world**: `bridge.ts` is the only thing that talks to the service worker; it
  translates `chrome.runtime` ↔ `postMessage`.
- **Service worker**: decides where each tool runs (one frame, all frames, or the tab)
  and resolves what only the extension can do: navigate, reload and capture.
- **Side panel**: the Claude session over the server's HTTP+SSE API. The session
  is created with the first message and closed when the panel closes.

To debug the extension itself, the service worker console (`chrome://extensions` →
«service worker») exposes `uih`: `await uih.runTool({ tabId, tool: "snapshot", args: {} })`,
`uih.discoverFrames(tabId)` (bypasses the frame cache).

### IDs per frame

Each document generates its own ids: the main frame has no prefix (`e4`, `r12`, `l3`,
`t1`) and each iframe has its own prefix (`fa7ke4`, `fa7kr12`). Claude only has to pass
the ref it read in the snapshot: the router checks the prefix and sends the call to that
frame. `snapshot`, `network_requests`, `console_logs` and `storage` combine all frames
with one header per frame, and in the parent's snapshot each `iframe` is marked with
`[frame=fa7k]` to show which section belongs to it; `frames` lists them.

### Extra tools (extension sessions only)

- `frames`: tab frames with URL and prefix.
- `reload`: reloads the tab and returns the snapshot once it has loaded.
- `navigate` accepts any URL (real load, not `pushState`).

## Known limits

- **screenshot** needs `activeTab`: it is granted when the panel is opened from the
  extension icon on that tab. If it fails, reopen the panel from the icon.
- Cropping the capture of an element inside a **cross-origin iframe** is not possible
  (its position cannot be computed): it returns the entire viewport and warns about it.
- `trace_start` / `trace_stop` and the **Record** button record the main frame;
  `trace_action` does work in any frame (it routes by ref).
- `evaluate` runs in the main frame unless the code uses a `$ref("fa7k…")` from another
  frame. If the page has a CSP without `unsafe-eval`, `evaluate` is not available.
- The session lives while the panel is open; closing it shuts down the `claude` process.
  Tab reloads are survived.
- `run_action` does not exist here: those actions are declared by the app that embeds
  the component.
- Chrome ≥ 119 (content scripts in the MAIN world and `sidePanel`).

## Security

This is a **development/staging** tool. It is not for production, nor for browsing with
it enabled on sites with real data:

- On each enabled page, `fetch`, XHR, console, timers, storage and IndexedDB are patched,
  and what is captured (with the redaction from `src/harness/devtools/redact.ts`, plus the
  keys you add in ⚙) is sent to the local server and from there to Claude. Redaction is
  best-effort.
- By default it is only injected into `localhost` and `127.0.0.1`; any other origin is an
  optional permission that you grant manually and can revoke from the panel.
- The server listens only on loopback (`HOST` to change it) and accepts CORS from
  `chrome-extension://` and localhost origins. To pin it to your extension:
  `ALLOWED_ORIGINS=chrome-extension://<id> bun run index.tsx`.
- That server launches `claude` with `permissionMode: "acceptEdits"` over the configured
  cwd: Claude can edit that repo. Use it in a repo you own, with changes under version
  control.
- The bridge↔harness channel uses `postMessage` on the page itself: the page's JS can see
  that traffic. Do not enable it on sites you do not trust.
- It asks for confirmation before destructive actions and before `evaluate` calls with
  side effects (this is in the system prompt), but review what it does.

## Test

```bash
bun run build:ext && bun run test:ext
```

Starts a site with an iframe, loads `extension/dist` into its own headless Chrome and
checks frames, prefix routing, actions inside the iframe, network and console
aggregation, capture, navigation and panel startup. It uses Node because Chrome 137+
only loads unpacked extensions via CDP over a pipe (fd 3/4 of the child process).

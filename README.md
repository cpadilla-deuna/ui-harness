# ui-harness

Chat with Claude Code inside a web app: Claude operates the UI and debugs it like a dev
(network, console, storage, performance, React inspector, interaction traces).

Two parts:

| | what |
|---|---|
| sessions server (`ui-harness` command) | runs the `claude` process and exposes it over HTTP + SSE |
| Chrome extension | the chat UI (side panel) and the in-page harness: the whole tab, iframes included, without touching the app |

> **Development / staging tool.** Do not use it on production sites or sites with real
> data. Read [Security](#security) before the first run.

## 1. Prerequisites

| need | check | install |
|---|---|---|
| Bun ≥ 1.2 (the server does not run on Node) | `bun --version` | `curl -fsSL https://bun.sh/install \| bash`, then open a new terminal |
| Claude Code, logged in | `claude --version` | see the [Claude Code docs](https://docs.claude.com/en/docs/claude-code), then run `claude` once and log in |
| Chrome ≥ 119 | `chrome://version` | — |
| Access to this GitHub repo | `git ls-remote git@github.com:cpadilla-deuna/ui-harness.git` lists refs | the repo is private: add an SSH key to your GitHub account (or run `gh auth login`) |

## 2. Install the server

Pick the **latest release tag** from
[github.com/cpadilla-deuna/ui-harness/tags](https://github.com/cpadilla-deuna/ui-harness/tags)
(`vX.Y.Z`). Always install a tag: tags include the built extension, `master` does not.
The examples below use `v0.1.0`; replace it.

**Option A, global (recommended): the `ui-harness` command works from any project.**
No `package.json` is needed, so it also works for non-JS repos.

```bash
bun add -g git+ssh://git@github.com/cpadilla-deuna/ui-harness.git#v0.1.0
ui-harness --help          # if "command not found": add ~/.bun/bin to PATH (bun prints the line)
```

**Option B, per project: pinned in that project's `package.json`.**

```bash
cd your-project
bun add -d git+ssh://git@github.com/cpadilla-deuna/ui-harness.git#v0.1.0
bun run ui-harness --help
```

With option B, run every command as `bun run ui-harness …`. **Do not use `bunx ui-harness`:**
if the package is not installed, `bunx` downloads an unrelated package with the same name
from the public npm registry.

If the repo were public, `github:cpadilla-deuna/ui-harness#v0.1.0` also works as the
install spec.

## 3. Install the Chrome extension (once)

```bash
ui-harness install-extension      # option B: bun run ui-harness install-extension
```

It prints the folder it copied the extension to (default `~/.ui-harness/extension`).

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select that folder. On macOS, in the file dialog press
   `Cmd+Shift+G` and paste the path.
4. Optional: pin the extension from Chrome's puzzle-piece menu so its icon is always visible.

Do not load the folder under `node_modules` (`ui-harness extension-path`): it moves when
the package is reinstalled or updated, and Chrome loses the extension.

## 4. Use it

1. Start your app (by default the extension only works on `localhost` and `127.0.0.1`).
2. In another terminal, start the server **from your project directory**:
   ```bash
   cd your-project
   ui-harness                      # option B: bun run ui-harness
   ```
   It prints `http://127.0.0.1:11000 · default cwd: <your-project>`. That cwd is the repo
   Claude reads and edits. To serve another directory: `ui-harness /path/to/repo`.
3. Open your app in Chrome and click the extension icon: the chat panel opens.
4. In the panel: ⚙ → **Available servers** → **Search**. It lists every running server
   (ports 11000-11019) with its directory and branch. Click the one for your project.
5. Ask Claude something, for example *"open the login page and tell me why the submit
   button does nothing"*.

Check the server by hand: `curl localhost:11000/about`.

Several repos at once: start `ui-harness` in each one. Each takes the next free port
(11000, 11001, …).

For an app on another origin (staging): ⚙ → **Enable this site**. Chrome asks for
permission for that origin and the tab reloads. Revoke it from the same panel.

Closing the panel ends the Claude session. Stop the server with `Ctrl+C`.

## Update

```bash
bun add -g git+ssh://git@github.com/cpadilla-deuna/ui-harness.git#v0.1.1   # or `bun add -d` in the project
ui-harness install-extension                                                # overwrites the copy
```

Then press **reload** on the extension in `chrome://extensions`, reload the tabs you were
using, and restart the server. Server and extension must be the same version.

## Uninstall / rollback

```bash
bun remove -g ui-harness          # or `bun remove ui-harness` in the project
rm -rf ~/.ui-harness
```

Then remove the extension in `chrome://extensions`. To go back to a previous version,
install the previous tag and run `install-extension` again.

## Commands

| command | what |
|---|---|
| `ui-harness [cwd]` | start the sessions server (default cwd: current directory) |
| `ui-harness install-extension [dir]` | copy the extension to `dir` (default `~/.ui-harness/extension`) |
| `ui-harness extension-path` | print the path of the extension inside the installed package |

Server environment variables: `PORT` (pin one exact port instead of scanning), `HOST`
(loopback by default), `ALLOWED_ORIGINS` (CORS; by default Chrome extensions and
localhost; to pin it to your extension:
`ALLOWED_ORIGINS=chrome-extension://<id> ui-harness`).

## Security

- The server launches `claude` with `permissionMode: "acceptEdits"` over the cwd:
  **Claude can edit files in that repo without asking.** Use it in a repo you own, on a
  branch, with changes under version control.
- It listens on loopback only (`HOST` to change it). Do not expose it on the network.
- On each enabled page, `fetch`, XHR, console, timers, storage and IndexedDB are patched,
  and what is captured is sent to the local server and from there to Claude. Redaction
  (`extension/src/harness/devtools/redact.ts`, plus the keys you add in ⚙) is
  best-effort: do not enable it on pages with real customer, cardholder or credential data.
- The page's JS can see the bridge↔harness `postMessage` traffic. Do not enable it on
  sites you do not trust.

More detail in [`extension/README.md`](extension/README.md): architecture, per-frame ids,
extra tools and known limits.

## Troubleshooting

| symptom | check |
|---|---|
| `ui-harness: command not found` | `~/.bun/bin` is not on `PATH`; or you used option B (use `bun run ui-harness`) |
| `error: Script not found "ui-harness"` | option B: run it inside the project where you ran `bun add -d` |
| `Extension not built` | you installed `master`; install a `vX.Y.Z` tag |
| `bun add` fails with a git or permission error | `git ls-remote git@github.com:cpadilla-deuna/ui-harness.git` must work; check your SSH key |
| `no commit matching "vX.Y.Z"` | the tag does not exist: check the [tags](https://github.com/cpadilla-deuna/ui-harness/tags) |
| panel finds no servers | is the server running? `curl localhost:11000/about`; click **Search** again |
| the extension does nothing on my page | only `localhost` / `127.0.0.1` by default: ⚙ → **Enable this site**; then reload the tab |
| CORS error in the panel | `ALLOWED_ORIGINS` is pinned to a different extension id |
| screenshot fails | reopen the panel from the extension icon on that tab (`activeTab`) |
| `evaluate` unavailable | the page's CSP has no `unsafe-eval` |
| nothing works after an update | reload the extension in `chrome://extensions`, reload the tab, restart the server |

## Development

```bash
git clone git@github.com:cpadilla-deuna/ui-harness.git && cd ui-harness
bun install
bun run build:ext                 # extension/dist (dev build)
bun run index.tsx [cwd]           # server from source
bun test                          # harness unit tests
bun run test:ext                  # extension smoke test in headless Chrome (needs build:ext)
```

```
bin/         CLI (ui-harness)
index.tsx    server entry; server/ has routes, sessions, SSE
extension/src/
  sidepanel/   chat UI (React) + the session client
  background/  service worker: tool router, frames, tab capture
  content/     bridge (ISOLATED) + harness entry (MAIN)
  harness/     injected into the page: browser/ (DOM tools) + devtools/ (capture)
  shared/      types, protocol, settings, server discovery
```

`extension/src/shared/types.ts` and `errors.ts` are also imported by `server/`: they are
the client-server contract.

### Release

`dist` is gitignored on `master`; a release tag carries it.

```bash
bun run release 0.1.1             # tests, minified build, version bump, tag v0.1.1 (no push)
git push origin master v0.1.1
```

Review the tag before pushing, and never move a published tag: publish a new version.

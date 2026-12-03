// Smoke test of the extension in headless Chrome (node, not bun: Chrome 137+ only
// loads extensions over CDP on a pipe, and the child's fd 3/4 must be opened).
//
//   bun run build:ext && bun run test:ext
//
// Starts a test site with an iframe, loads extension/dist in its own headless
// Chrome and checks the full path: content scripts in all frames, routing by ref
// prefix, network/console aggregation, capture, real navigation and side panel
// startup.
//
import { createServer } from "node:http";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { launchChrome } from "./pipe.mjs";

const DIR = import.meta.dirname;
const BUILD = `${import.meta.dirname}/../dist`;
// Copy with <all_urls> so screenshot can be tested without the user gesture
// that grants activeTab (in real use it is granted by opening the panel from the icon).
const EXT = `${import.meta.dirname}/dist-test`;
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SITE = 5182;
const CDP = 9414;
// Fake sessions server, to check that the panel discovers instances on 11000+
// and shows the directory each one serves.
const ABOUT_CWD = "/tmp/e2e-fake-repo";
const ABOUT_BASE = 11000;
const ABOUT_SPAN = 20;
let failures = 0;

const site = createServer((req, res) => {
  const path = req.url.split("?")[0];
  if (path.startsWith("/api/")) return res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  if (path === "/favicon.ico") return res.writeHead(204).end();
  const file = path === "/" ? "/page.html" : path;
  res.writeHead(200, { "Content-Type": "text/html" }).end(readFileSync(`${DIR}${file}`));
}).listen(SITE, "127.0.0.1");

const about = createServer((req, res) => {
  if (req.url.startsWith("/models")) {
    return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([
      { value: "default", displayName: "Default (recommended)", description: "Opus", resolvedModel: "claude-opus-5-5" },
      { value: "sonnet", displayName: "Sonnet 5.5", description: "Most efficient", resolvedModel: "claude-sonnet-5-5" },
      { value: "haiku", displayName: "Haiku 5.5", description: "Fastest", resolvedModel: "claude-haiku-5-5" },
    ]));
  }
  if (!req.url.startsWith("/about")) return res.writeHead(404).end("{}");
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
    service: "ai-interface",
    url: `http://127.0.0.1:${aboutPort}`,
    host: "127.0.0.1",
    port: aboutPort,
    pid: 4242,
    cwd: ABOUT_CWD,
    name: "e2e-fake-repo",
    branch: "e2e",
    sessions: 0,
    startedAt: new Date().toISOString(),
    uptimeMs: 0,
  }));
});
const aboutPort = await listenInRange(about, ABOUT_BASE, ABOUT_SPAN);
console.log(`fake sessions server on ${aboutPort} (cwd ${ABOUT_CWD})`);

rmSync(EXT, { recursive: true, force: true });
cpSync(BUILD, EXT, { recursive: true });
const manifest = JSON.parse(readFileSync(`${EXT}/manifest.json`, "utf8"));
manifest.host_permissions = ["<all_urls>"];
writeFileSync(`${EXT}/manifest.json`, JSON.stringify(manifest, null, 2));

rmSync(`${DIR}/profile-e2e`, { recursive: true, force: true });
const chrome = launchChrome({
  chromePath: CHROME,
  extensionPath: EXT,
  userDataDir: `${DIR}/profile-e2e`,
  port: CDP,
  url: "about:blank",
});

try {
  await waitFor(() => fetch(`http://127.0.0.1:${CDP}/json/version`).then((r) => r.ok).catch(() => false), 20_000, "CDP");
  const loaded = await chrome.send("Extensions.loadUnpacked", { path: EXT });
  console.log(`extension loaded: ${loaded.id}`);

  // The tab is opened after loading the extension so that it injects its scripts.
  const page = await chrome.send("Target.createTarget", { url: `http://127.0.0.1:${SITE}/` });
  await sleep(1500);

  const worker = await waitFor(() => findWorker(loaded.id), 20_000, "extension service worker");
  const sw = await evaluator(worker.webSocketDebuggerUrl);

  const found = await waitFor(async () => {
    const value = await sw(`
      const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1:${SITE}/*" });
      if (!tab) return null;
      const frames = await uih.discoverFrames(tab.id).catch((e) => String(e));
      return typeof frames === "string" ? null : { tabId: tab.id, frames };
    `);
    return value ?? false;
  }, 20_000, "frames with harness");

  const child = found.frames.find((f) => f.prefix !== "");
  check("discovers the tab's 2 frames", found.frames.length === 2, found.frames.map((f) => `${f.prefix || "main"}:${f.url.split("/").pop()}`).join(", "));
  check("the iframe has its own id prefix", Boolean(child?.prefix), child?.prefix);

  const tabId = found.tabId;
  const snapshot = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "snapshot", args: {} })).text`);
  check("snapshot aggregates both frames", snapshot.includes("main frame") && snapshot.includes(`frame ${child.prefix}`));
  check("the snapshot lists the iframe in place", snapshot.includes('iframe "Payment widget"'));
  check("the iframe in the snapshot points to its frame", snapshot.includes(`[frame=${child.prefix}]`));
  check("the iframe's refs carry the prefix", new RegExp(`ref=${child.prefix}e\\d`).test(snapshot));

  const ref = new RegExp(`textbox[^\\n]*\\[ref=(${child.prefix}e\\d+)\\]`).exec(snapshot)?.[1];
  const filled = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "fill", args: { ref: ${JSON.stringify(ref)}, value: "4111 1111" } })).text`);
  check("fill inside the iframe (routing by prefix)", filled.includes('Typed "4111 1111"'), firstLine(filled));

  const clickRef = new RegExp(`button "Confirm" \\[ref=(${child.prefix}e\\d+)\\]`).exec(snapshot)?.[1];
  const clicked = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "click", args: { ref: ${JSON.stringify(clickRef)} } })).text`);
  check("click in the iframe returns its console and network delta", clicked.includes("widget failure") && clicked.includes("/api/tokenize"), firstLine(clicked));

  const logs = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "console_logs", args: { level: "error" } })).text`);
  check("console_logs aggregates the iframe error", logs.includes("widget failure"));

  const payRef = /button "Pay" \[ref=(e\d+)\]/.exec(snapshot)?.[1];
  await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "click", args: { ref: ${JSON.stringify(payRef)} } })).text`);
  const net = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "network_requests", args: {} })).text`);
  check("network_requests sees requests from both frames", net.includes("/api/tokenize") && net.includes("/api/pay"));

  const framesOut = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "frames", args: {} })).text`);
  check("frames lists both documents", framesOut.includes("widget.html"));

  const shot = await sw(`
    const out = await uih.runTool({ tabId: ${tabId}, tool: "screenshot", args: {} });
    return { text: out.text, bytes: out.image ? out.image.data.length : 0 };
  `);
  check("real screenshot of the tab", shot.bytes > 1000, `${shot.bytes} chars base64`);

  const shotRef = await sw(`
    const out = await uih.runTool({ tabId: ${tabId}, tool: "screenshot", args: { ref: ${JSON.stringify(clickRef)} } });
    return { text: out.text, bytes: out.image ? out.image.data.length : 0 };
  `);
  check("cropped screenshot of an iframe element", shotRef.text.includes("Capture of element"), shotRef.text);

  const nav = await sw(`return (await uih.runTool({ tabId: ${tabId}, tool: "navigate", args: { path: "/widget.html" } })).text`);
  check("navigate does a real load and returns a snapshot", nav.includes("Navigated to") && nav.includes("Card"), firstLine(nav));

  const panel = await openPanel(loaded.id);
  check("the side panel mounts the chat", panel.html.includes("uih-panel"));

  // ⚙ opens the settings: the picker scans 11000+ and lists each server's path.
  await panel.evalIn(`document.querySelector(".uih-icon")?.click()`);
  const list = await waitFor(
    async () => {
      const text = await panel.evalIn(`return document.querySelector(".uih-servers")?.textContent ?? ""`);
      return text.includes(ABOUT_CWD) ? text : false;
    },
    15_000,
    "the discovered servers",
  );
  check("the panel discovers the server and shows its path", list.includes(ABOUT_CWD), firstLine(list));

  await panel.evalIn(`
    const row = [...document.querySelectorAll(".uih-server")]
      .find((b) => b.textContent.includes(${JSON.stringify(ABOUT_CWD)}));
    row?.click();
  `);
  const selected = await waitFor(
    async () => {
      const value = await panel.evalIn(`return document.querySelector(".uih-settings input")?.value ?? ""`);
      return value.includes(String(aboutPort)) ? value : false;
    },
    5000,
    "the selected server",
  );
  check("selecting an instance writes its URL to the settings", selected.endsWith(`:${aboutPort}`), selected);

  // The model picker loads the server's list when it is opened.
  const options = await waitFor(
    async () => {
      // React listens to focusin/mousedown, not a synthetic "focus" event.
      await panel.evalIn(`
        const select = document.querySelector(".uih-model");
        select?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      `);
      const text = await panel.evalIn(`return document.querySelector(".uih-model")?.textContent ?? ""`);
      return text.includes("Sonnet 5.5") ? text : false;
    },
    10_000,
    "the model list",
  );
  check("the picker lists the server's models", options.includes("Haiku 5.5"), firstLine(options));

  await panel.evalIn(`
    const select = document.querySelector(".uih-model");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(select, "haiku");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  `);
  const stored = await waitFor(
    async () => {
      const value = await panel.evalIn(`
        const { settings } = await chrome.storage.local.get("settings");
        return settings?.model ?? "";
      `);
      return value || false;
    },
    5000,
    "the stored model",
  );
  check("choosing a model persists it in the panel settings", stored === "haiku", stored);

  check("the side panel throws no errors", panel.errors.length === 0, panel.errors.join(" | ") || "no errors");
  panel.close();

  console.log(failures === 0 ? "\n✅ all green" : `\n❌ ${failures} failures`);
} catch (err) {
  failures++;
  console.error("error:", err);
} finally {
  chrome.child.kill();
  site.close();
  about.close();
  // Chrome still writes to its profile while it exits.
  await sleep(500);
  for (const path of [`${DIR}/profile-e2e`, EXT])
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failures === 0 ? 0 : 1);

// ---------- helpers ----------

function check(label, ok, detail) {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${label}${detail === undefined ? "" : ` — ${String(detail).slice(0, 140)}`}`);
}

function firstLine(text) { return String(text).split("\n").slice(0, 2).join(" / "); }

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => false);
    if (value) return value;
    if (Date.now() > until) throw new Error(`Timeout waiting for ${what}`);
    await sleep(300);
  }
}

async function findWorker(extensionId) {
  const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
  return list.find((t) => t.type === "service_worker" && t.url.includes(extensionId)) ?? false;
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot connect: ${url}`)), { once: true });
  });
  return ws;
}

/** Evaluates async code in a target and returns the value. */
async function evaluator(wsUrl) {
  const ws = await connect(wsUrl);
  let id = 0;
  return (code) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const onMessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== callId) return;
        ws.removeEventListener("message", onMessage);
        const details = msg.result?.exceptionDetails;
        if (details) return reject(new Error(details.exception?.description ?? details.text));
        resolve(msg.result?.result?.value);
      };
      ws.addEventListener("message", onMessage);
      ws.send(JSON.stringify({
        id: callId,
        method: "Runtime.evaluate",
        params: { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true },
      }));
    });
}

/** Listens on the first free port of the range (like the real server). */
function listenInRange(server, basePort, span) {
  return new Promise((resolve, reject) => {
    let port = basePort;
    const onError = (err) => {
      if (err.code !== "EADDRINUSE" || port >= basePort + span - 1) return reject(err);
      server.listen(++port, "127.0.0.1");
    };
    server.on("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      resolve(port);
    });
    server.listen(port, "127.0.0.1");
  });
}

/** The side panel is an extension page: it is opened as a tab and driven by CDP. */
async function openPanel(extensionId) {
  const { targetId } = await chrome.send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/sidepanel.html`,
  });
  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    return list.find((t) => t.id === targetId) ?? false;
  }, 10_000, "panel tab");

  const ws = await connect(target.webSocketDebuggerUrl);
  const errors = [];
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error")
      errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    if (msg.method === "Runtime.exceptionThrown")
      errors.push(msg.params.exceptionDetails?.exception?.description ?? "exception");
  });
  ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
  await sleep(2000);

  let id = 1;
  const evalIn = (code) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const onMessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== callId) return;
        ws.removeEventListener("message", onMessage);
        const details = msg.result?.exceptionDetails;
        if (details) return reject(new Error(details.exception?.description ?? details.text));
        resolve(msg.result?.result?.value);
      };
      ws.addEventListener("message", onMessage);
      ws.send(JSON.stringify({
        id: callId,
        method: "Runtime.evaluate",
        params: { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true },
      }));
    });

  const html = await evalIn("return document.body.innerHTML");
  return { html, errors, evalIn, close: () => ws.close() };
}

// Browser tools for Claude: declared on the server as in-process MCP,
// but executed in the browser by the extension's harness (extension/src/harness).

import {
  createSdkMcpServer,
  tool,
  type AnyZodRawShape,
  type SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { errorMessage } from "../extension/src/shared/errors";
import {
  MAX_WAIT_MS,
  type ActionSpec,
  type BrowserOutput,
  type BrowserTool,
  type SessionClient,
  type ToolInput,
} from "../extension/src/shared/types";

/** Runs a tool in the browser and returns its result (text + optional image). */
export type BrowserCall = (tool: BrowserTool, args: ToolInput) => Promise<BrowserOutput>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = SdkMcpToolDefinition<any>;
type CallToolResult = Awaited<ReturnType<AnyTool["handler"]>>;

const ACTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DESCRIPTION = 1000;
const MAX_LIST_LIMIT = 200;
const READ_ONLY = { annotations: { readOnlyHint: true } };

const BASE_PROMPT = `The user is a developer talking to you from a chat embedded in their web app (in dev/staging). Besides your usual tools (including the repo code in your cwd), you can operate and debug the page with the tools of the "browser" server.

Operating the page:
- Before acting, call snapshot to see the page. Elements are identified with [ref=eN]; refs may change after each action, always use the ones from the latest snapshot.
- Each action returns a new snapshot and, if any, the requests and console errors it caused: verify the effect before continuing.
- If a declared action (run_action) does what was asked, prefer it over manipulating the DOM.
- Ask for confirmation before destructive or irreversible actions (delete, pay, send) unless the user has explicitly asked for them.

Debugging (like a dev with DevTools):
- "Something fails": console_logs {level:"error"} and network_requests {status:"failed"} first; then network_request {id} for headers/bodies and the stack of the caller. Cross-check with the repo code.
- "What happens / what gets called when I do X?": trace_action {ref, action} runs the interaction and returns the timeline (handler, requests with their file:line origin, timers, storage, IndexedDB, renders, DOM, errors). If the user attaches a [trace tN], read it with trace_get.
- Stored data: storage (local, session, cookies, indexeddb, cache, serviceworkers).
- Slowness: performance (summary, vitals, resources, longtasks). Clarify that in dev the timings do not represent production.
- UI/layout: inspect {ref} (styles, box, visibility, React props/hooks) and screenshot to see the page.
- Async flows: wait_for {text|ref|networkIdle}.
- evaluate runs arbitrary JS in the page: use it only if the other tools are not enough. Before any evaluate that changes state (writes storage, calls APIs, mutates the app), ask the user for confirmation. Do not use it to read or exfiltrate credentials.
- Sensitive data arrives as [REDACTED]: do not try to recover it or ask for it.
- If the user attaches an element marker [selected element: ...] (emitted by the element picker; keep the marker text as-is), use that ref/JSX as the starting point.

- Do not invent data or causes: distinguish what was observed from what you assume. If something is ambiguous, ask.
- Be brief and respond in the user's language: what you found (with evidence: request/log ids, file:line) and what you propose or did.`;

const EXTENSION_PROMPT = `

You are connected to a Chrome tab with an extension (not to an app that embeds the chat), so you see the whole tab:
- The page may have several frames (iframes, including cross-origin ones). Refs and ids of a non-main frame carry a prefix (fa7ke12, fa7kr3): use them as-is and the tool runs in that frame. frames lists the frames with their URL and prefix.
- snapshot, network_requests, console_logs, and storage aggregate all frames, each under its own header.
- navigate accepts any URL (including other domains) and performs a full load; reload reloads the tab. The session survives reloads: after navigating, earlier refs and ids are no longer valid.
- screenshot captures the real tab (not a rendered approximation): useful for seeing iframes, canvas, and video.
- Instrumentation is installed when each document loads, so network_requests and console_logs include what happened before the chat was opened.`;

/** Instructions for Claude depending on who executes the tools. */
export function systemPrompt(client: SessionClient): string {
  return client === "extension" ? `${BASE_PROMPT}${EXTENSION_PROMPT}` : BASE_PROMPT;
}

/** Validates and normalizes the actions received from the client (untrusted). */
export function parseActions(raw: unknown): ActionSpec[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((action) => {
    const parsed = parseAction(action);
    return parsed ? [parsed] : [];
  });
}

function parseAction(raw: unknown): ActionSpec | null {
  const { name, description, params } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !ACTION_NAME.test(name)) return null;
  return {
    name,
    description: typeof description === "string" ? description.slice(0, MAX_DESCRIPTION) : "",
    params: isObject(params) ? params : undefined,
  };
}

export interface BrowserServerOptions {
  call: BrowserCall;
  actions: ActionSpec[];
  client?: SessionClient;
}

/** MCP server `browser`: generic DOM tools + `run_action` when there are actions. */
export function createBrowserServer({ call, actions, client = "page" }: BrowserServerOptions) {
  const define = toolFactory(call);
  const tools = [...domTools(define, client), ...debugTools(define), ...traceTools(define)];
  if (client === "extension") tools.push(...extensionTools(define));
  if (actions.length > 0) tools.push(actionTool(define, actions));
  return createSdkMcpServer({ name: "browser", tools, alwaysLoad: true });
}

type ToolExtras = Parameters<typeof tool>[4];

interface ToolSpec {
  description: string;
  schema: AnyZodRawShape;
  extras?: ToolExtras;
}

type DefineTool = (name: BrowserTool, spec: ToolSpec) => AnyTool;

/** Creates MCP tools whose handler forwards the call to the browser. */
function toolFactory(call: BrowserCall): DefineTool {
  return (name, { description, schema, extras }) => {
    const forward = async (args: ToolInput): Promise<CallToolResult> => {
      try {
        return outputResult(await call(name, args));
      } catch (err) {
        return { ...textResult(errorMessage(err)), isError: true };
      }
    };
    // The SDK types `tools` as SdkMcpToolDefinition<any>; the cast avoids its variance.
    return tool(name, description, schema, forward, extras) as AnyTool;
  };
}

function domTools(define: DefineTool, client: SessionClient): AnyTool[] {
  const ref = z.string().describe("Element ref from the latest snapshot (e.g. e12)");
  const optionalRef = ref.optional();

  return [
    define("snapshot", {
      description:
        "Returns the accessible tree of the current page (URL, title, interactive elements with their ref, texts and states).",
      schema: {},
      extras: READ_ONLY,
    }),
    define("click", { description: "Clicks an element.", schema: { ref } }),
    define("fill", {
      description: "Replaces the value of an input, textarea, or contenteditable element.",
      schema: { ref, value: z.string() },
    }),
    define("select", {
      description: "Selects an option (by value or visible text) in a <select>.",
      schema: { ref, value: z.string() },
    }),
    define("press", {
      description:
        "Presses a key (Enter, Escape, Tab, ArrowDown…) on an element or on the focused element.",
      schema: { key: z.string(), ref: optionalRef },
    }),
    define("scroll", {
      description: "Scrolls the page or brings an element into view.",
      schema: {
        ref: optionalRef,
        direction: z.enum(["up", "down", "top", "bottom"]).optional(),
      },
    }),
    define("navigate", {
      description:
        client === "extension"
          ? "Navigates the tab to a URL or path (full load; earlier refs and ids are lost)."
          : "Navigates to a path on the same origin (e.g. /settings). Other domains are not allowed.",
      schema: { path: z.string() },
    }),
  ];
}

function debugTools(define: DefineTool): AnyTool[] {
  const limit = z.number().int().min(1).max(MAX_LIST_LIMIT).optional();
  const ref = z.string().describe("Element ref from the latest snapshot (e.g. e12)");

  return [
    define("network_requests", {
      description:
        "Lists captured requests (fetch/XHR/beacon): method, URL, status, duration, correlation ids, and who called them (file:line). Sensitive data redacted.",
      schema: {
        url: z.string().optional().describe("Filters by URL substring"),
        method: z.string().optional(),
        status: z.string().optional().describe('"failed", "pending", "2xx".."5xx", or an exact code'),
        since: z.string().optional().describe("Only entries after this id (e.g. r12)"),
        limit,
      },
      extras: READ_ONLY,
    }),
    define("network_request", {
      description:
        "Details of a request: headers, bodies (redacted), timing (DNS/connection/TTFB/download), and the full stack of its caller.",
      schema: { id: z.string().describe("Request id (e.g. r12)") },
      extras: READ_ONLY,
    }),
    define("console_logs", {
      description:
        "Console logs and unhandled errors (window.onerror, rejected promises) with the stack resolved to file:line.",
      schema: {
        level: z.string().optional().describe('"error", "warn", "log", "info", "debug", or several separated by commas'),
        search: z.string().optional(),
        since: z.string().optional().describe("Only entries after this id (e.g. l7)"),
        limit,
      },
      extras: READ_ONLY,
    }),
    define("storage", {
      description:
        "Data stored by the page: localStorage, sessionStorage, cookies (non-HttpOnly), IndexedDB (DBs, stores, records), Cache Storage, and service workers. Sensitive values redacted.",
      schema: {
        area: z.enum(["all", "local", "session", "cookies", "indexeddb", "cache", "serviceworkers"]).optional(),
        key: z.string().optional().describe("local/session/cookie key to view the full value"),
        db: z.string().optional().describe("IndexedDB database name"),
        store: z.string().optional().describe("IndexedDB object store to list records from"),
        limit,
      },
      extras: READ_ONLY,
    }),
    define("performance", {
      description:
        "Load and runtime performance: Navigation Timing, Web Vitals (FCP, LCP, CLS, approx. INP), slow/heavy/render-blocking resources, long tasks, and Long Animation Frames with the responsible script.",
      schema: {
        section: z.enum(["summary", "vitals", "resources", "longtasks"]).optional(),
        type: z.string().optional().describe("With section=resources: initiatorType (script, img, fetch, css…)"),
      },
      extras: READ_ONLY,
    }),
    define("inspect", {
      description:
        "Inspects an element: box, computed styles, why it may be hidden or not receive clicks and, with React, the component, JSX location, handlers, props, and hooks/state.",
      schema: { ref, react: z.boolean().optional().describe("Include React info (default true)") },
      extras: READ_ONLY,
    }),
    define("screenshot", {
      description: "Captures the current viewport or an element (rendered approximation in the page).",
      schema: { ref: ref.optional() },
      extras: READ_ONLY,
    }),
    define("wait_for", {
      description:
        "Waits for text or an element to appear (or to disappear with gone), and/or for the network to go idle.",
      schema: {
        text: z.string().optional(),
        ref: ref.optional(),
        gone: z.boolean().optional(),
        networkIdle: z.boolean().optional(),
        timeoutMs: z.number().int().min(100).max(MAX_WAIT_MS).optional(),
      },
      extras: READ_ONLY,
    }),
    define("evaluate", {
      description:
        "Runs JS in the page and returns the serialized result (redacted). Accepts an expression or a body with return; may use await. Helpers: $ref(ref) → element, $fiber(ref) → React fiber. Ask for confirmation before side effects.",
      schema: { code: z.string() },
    }),
  ];
}

function traceTools(define: DefineTool): AnyTool[] {
  return [
    define("trace_action", {
      description:
        "Runs an interaction and traces everything it causes until the page is idle: the handler that runs (component + JSX), requests with their file:line origin, timers, storage, IndexedDB, navigation, React renders, DOM changes, and errors.",
      schema: {
        ref: z.string().optional().describe("Element to act on (for press, defaults to the focused element)"),
        action: z.enum(["click", "submit", "press"]).optional().describe("Default click"),
        key: z.string().optional().describe("Key for press (default Enter)"),
        timeoutMs: z.number().int().min(500).max(MAX_WAIT_MS).optional(),
      },
    }),
    define("trace_start", {
      description:
        "Starts recording a trace for a multi-step flow or an interaction the user is about to perform. End it with trace_stop.",
      schema: { label: z.string().optional() },
      extras: READ_ONLY,
    }),
    define("trace_stop", {
      description: "Stops a trace and returns its timeline.",
      schema: { id: z.string().optional().describe("Trace id (default: the active one)") },
      extras: READ_ONLY,
    }),
    define("trace_get", {
      description: "Reads a saved trace (e.g. one recorded by the user). Without an id, lists the traces.",
      schema: {
        id: z.string().optional(),
        section: z.enum(["timeline", "requests", "dom", "renders", "all"]).optional(),
      },
      extras: READ_ONLY,
    }),
  ];
}

/** Tools that only make sense with the extension (the tab is in control, not the page). */
function extensionTools(define: DefineTool): AnyTool[] {
  return [
    define("frames", {
      description: "Lists the tab's frames (URL, title, and the prefix carried by their refs and ids).",
      schema: {},
      extras: READ_ONLY,
    }),
    define("reload", {
      description: "Reloads the tab and returns the snapshot of the reloaded page.",
      schema: {},
    }),
  ];
}

function actionTool(define: DefineTool, actions: ActionSpec[]): AnyTool {
  const names = actions.map((a) => a.name) as [string, ...string[]];
  return define("run_action", {
    description: `Runs an action declared by the application. Prefer it over manipulating the DOM.\nAvailable actions:\n${actionCatalog(actions)}`,
    schema: {
      name: z.enum(names),
      args: z.record(z.string(), z.unknown()).optional(),
    },
  });
}

function actionCatalog(actions: ActionSpec[]): string {
  return actions
    .map(({ name, description, params }) => {
      const line = `- ${name}: ${description}`;
      return params ? `${line}\n  params (JSON Schema): ${JSON.stringify(params)}` : line;
    })
    .join("\n");
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

function outputResult({ text, image }: BrowserOutput): CallToolResult {
  if (!image) return textResult(text);
  return {
    content: [
      { type: "text", text },
      { type: "image", data: image.data, mimeType: image.mimeType },
    ],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

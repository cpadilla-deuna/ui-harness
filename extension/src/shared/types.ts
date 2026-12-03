export type ToolInput = Record<string, unknown>;

/** Tools that act on the page (return a snapshot + error delta). */
export type ActionTool =
  | "click"
  | "fill"
  | "select"
  | "press"
  | "scroll"
  | "navigate"
  | "run_action"
  | "trace_action";

/** Inspection/debug tools (do not modify the page, except `evaluate`). */
export type QueryTool =
  | "snapshot"
  | "network_requests"
  | "network_request"
  | "console_logs"
  | "storage"
  | "performance"
  | "inspect"
  | "evaluate"
  | "screenshot"
  | "wait_for"
  | "trace_start"
  | "trace_stop"
  | "trace_get";

/** Tools that exist only when the client is the Chrome extension. */
export type ExtensionTool = "frames" | "reload";

/** Browser tools the server exposes to Claude (MCP `browser`). */
export type BrowserTool = ActionTool | QueryTool | ExtensionTool;

/**
 * Who executes the browser tools:
 * - `extension`: the Chrome extension (whole tab, all frames). The only client today.
 * - `page`: legacy in-page client (a single document); kept for the server's default.
 */
export type SessionClient = "page" | "extension";

export type ImageMimeType = "image/jpeg" | "image/png";

export type BrowserImage = { data: string; mimeType: ImageMimeType };

/** Output of a browser tool: text and, optionally, an image. */
export type BrowserOutput = { text: string; image?: BrowserImage };

/** Maximum wait for wait_for / trace_action (the bridge aborts at 30s). */
export const MAX_WAIT_MS = 25_000;

/** Prefix Claude Code uses to name the tools of the MCP `browser` server. */
export const BROWSER_TOOL_PREFIX = "mcp__browser__";

/** App-specific action that Claude can invoke with `run_action`. */
export type UIAction = {
  /** What it does and when to use it; Claude reads this to decide. */
  description: string;
  /** JSON Schema of the arguments (optional). */
  params?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => unknown | Promise<unknown>;
};

/** Metadata of an action sent to the server (without `run`). */
export type ActionSpec = {
  name: string;
  description: string;
  params?: Record<string, unknown>;
};

/** Browser response to the server for a tool call. */
export type BrowserResult = ({ ok: true } & BrowserOutput) | { ok: false; error: string };

/** Extra redaction (added to the defaults) for network/storage/console data. */
export type RedactConfig = {
  /** Headers (case-insensitive) whose value is hidden. */
  headers?: string[];
  /** Object/query/storage keys whose value is hidden. */
  keys?: (string | RegExp)[];
};

export type DevtoolsConfig = {
  redact?: RedactConfig;
  /** Injects a W3C `traceparent` into same-origin requests during a trace. */
  propagateTrace?: boolean;
};

/** A model the server can run a session with (`GET /models`). */
export type ModelOption = {
  /** What to send as `model` (an id or an alias such as `sonnet`). */
  value: string;
  /** Wire id the alias resolves to, when the SDK reports it. */
  resolvedModel?: string;
  displayName: string;
  description: string;
};

/** Max images per message, and max base64 size of each (the API caps at 5 MB). */
export const MAX_MESSAGE_IMAGES = 5;
export const MAX_IMAGE_BASE64_BYTES = 5_000_000;

export type ChatItem =
  | { kind: "user" | "assistant" | "info" | "error"; text: string; images?: BrowserImage[] }
  | { kind: "tool"; name: string; input: ToolInput };

/** A past extension session the server can resume (see server/history.ts). */
export type HistoryEntry = {
  sessionId: string;
  cwd: string;
  title: string;
  lastModified: number;
};

/** Payloads of the SSE events emitted by the server (see ../index.tsx). */
export type ServerEvents = {
  ready: { id: string; sessionId?: string; busy: boolean };
  init: { sessionId: string; model: string };
  text: { text: string };
  tool_use: { id: string; name: string; input?: ToolInput };
  result: {
    subtype: string;
    numTurns: number;
    durationMs: number;
    costUsd: number;
    result?: string;
  };
  queued: { text: string };
  /** The session's model changed (null = the CLI's default). */
  model: { model: string | null };
  browser_call: { callId: string; tool: BrowserTool; args: ToolInput };
  interrupted: Record<string, never>;
  error: { message: string };
  closed: Record<string, never>;
};

export type ServerEventName = keyof ServerEvents;

export type ServerEventHandlers = {
  [E in ServerEventName]?: (data: ServerEvents[E]) => void;
};

/** Identifies the server (`GET /about`): tells one instance from another. */
export const SERVICE_ID = "ai-interface";

/** First port a server takes, and how many consecutive ports it may use. */
export const BASE_PORT = 11_000;
export const PORT_SPAN = 20;

/**
 * Answer of `GET /about`. Every instance serves a different repo, so clients
 * discover the running ones (ports 11000+) and show their `cwd` to pick from.
 */
export type AboutInfo = {
  /** Always SERVICE_ID: distinguishes it from any other dev server on the port. */
  service: typeof SERVICE_ID;
  /** Base URL the client reached it on (`http://127.0.0.1:11001`). */
  url: string;
  host: string;
  port: number;
  pid: number;
  /** Default working directory of new sessions: the repo Claude edits. */
  cwd: string;
  /** Last segment of `cwd`, to label the instance. */
  name: string;
  /** Current git branch of `cwd`, when it is a repo. */
  branch?: string;
  /** Open sessions right now. */
  sessions: number;
  startedAt: string;
  uptimeMs: number;
};

/** Context attached to the next message (picked element, recorded trace). */
export type Attachment = { id: string; label: string; context: string };

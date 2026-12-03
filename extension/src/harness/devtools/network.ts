// Network capture: patches fetch, XMLHttpRequest and sendBeacon. Stores
// headers, bodies (snippet), timing, errors and the stack of the caller.

import { RingBuffer, idGenerator } from "./buffer";
import { emit } from "./bus";
import { nativeFetch } from "./native";
import { redactBody, redactHeaders, redactUrl } from "./redact";
import { clampLimit, clip, formatBytes, limitOutput } from "./serialize";
import { appFrames, captureStack, formatFrames, resolveFrames, type Frame } from "./stack";
import { state } from "./state";

export type NetworkEntry = {
  id: string;
  kind: "fetch" | "xhr" | "beacon";
  method: string;
  url: string;
  /** performance.now() at start. */
  start: number;
  end?: number;
  status?: number;
  statusText?: string;
  error?: string;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  /** Why there is no response body (binary, stream, too large…). */
  responseNote?: string;
  initiator: Frame[];
  traceId?: string;
  /** Finished (including reading the body). */
  done: boolean;
};

export type RequestFilter = {
  url?: string;
  method?: string;
  status?: string;
  /** Only requests after this id (e.g. "r12"). */
  since?: string;
  limit?: number;
};

const MAX_ENTRIES = 500;
const MAX_BODY = 16_000;
const MAX_READ_BYTES = 2_000_000;
const SHOW_BODY = 4_000;
const INITIATOR_FRAMES = 8;
const LISTED_FRAMES = 2;
const DEFAULT_LIST_LIMIT = 30;
const MAX_EARLY_REQUESTS = 10;
const HEADER_VALUE_LIMIT = 300;
const CORRELATION_VALUE_LIMIT = 60;
const DISPLAY_URL_LIMIT = 200;
const TIMING_MATCH_TOLERANCE_MS = 100;
const SPAN_ID_HEX_LENGTH = 16;
const W3C_TRACE_ID_HEX_LENGTH = 32;
const TRACE_FLAGS_SAMPLED = "01";
const BEACON_METHOD = "POST";
const TEXT_TYPES = /json|text\/(?!event-stream)|xml|javascript|x-www-form-urlencoded|graphql/i;
/** Response headers that let you follow the request in backend logs. */
const CORRELATION_HEADERS = [
  "x-request-id",
  "x-correlation-id",
  "x-trace-id",
  "traceparent",
  "x-amzn-trace-id",
  "x-b3-traceid",
  "x-cloud-trace-context",
  "request-id",
  "cf-ray",
];

const entries = new RingBuffer<NetworkEntry>(MAX_ENTRIES);
const nextId = idGenerator("r");
let installedAt = 0;

export function installNetwork(): void {
  installedAt = performance.now();
  patchFetch();
  patchXhr();
  patchBeacon();
}

// ---------- Recording ----------

interface BeginParams {
  kind: NetworkEntry["kind"];
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function begin({ kind, method, url, headers, body }: BeginParams): NetworkEntry | null {
  if (state.suppress > 0) return null;
  const entry: NetworkEntry = {
    id: nextId(),
    kind,
    method: method.toUpperCase(),
    url: absoluteUrl(url),
    start: performance.now(),
    requestHeaders: headers,
    requestBody: describeBody(body),
    initiator: appFrames(captureStack(), INITIATOR_FRAMES),
    traceId: state.activeTrace?.id,
    done: false,
  };
  entries.push(entry);
  emit("requestStart", entry);
  return entry;
}

function finish(entry: NetworkEntry): void {
  if (entry.done) return;
  entry.done = true;
  entry.end ??= performance.now();
  emit("requestEnd", entry);
}

// ---------- fetch ----------

function patchFetch(): void {
  window.fetch = async function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
    const req = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const method = init?.method ?? req?.method ?? "GET";
    const headers = new Headers(init?.headers ?? req?.headers);

    const entry = begin({ kind: "fetch", method, url, headers: headersToObject(headers), body: init?.body });
    if (entry) {
      const traced = withTraceparent({ entry, input, init, headers });
      input = traced.input;
      init = traced.init;
    }

    try {
      const res = await nativeFetch(input, init);
      if (entry) {
        entry.end = performance.now();
        entry.status = res.status;
        entry.statusText = res.statusText;
        entry.responseHeaders = headersToObject(res.headers);
        void readResponse(entry, res);
      }
      return res;
    } catch (err) {
      if (entry) {
        entry.error = isAbort(err) ? "aborted" : errorText(err);
        finish(entry);
      }
      throw err;
    }
  } as typeof fetch;
}

async function readResponse(entry: NetworkEntry, res: Response): Promise<void> {
  try {
    const note = unreadableBodyNote(res);
    if (note) {
      entry.responseNote = note;
      return;
    }
    entry.responseBody = clip(await res.clone().text(), MAX_BODY);
  } catch (err) {
    entry.responseNote = `could not read body: ${errorText(err)}`;
  } finally {
    finish(entry);
  }
}

interface TraceparentParams {
  entry: NetworkEntry;
  input: RequestInfo | URL;
  init: RequestInit | undefined;
  headers: Headers;
}

/** Why the body of this response will not be read, or undefined if it will. */
function unreadableBodyNote(res: Response): string | undefined {
  const type = res.headers.get("content-type") ?? "";
  const length = Number(res.headers.get("content-length") ?? 0);
  if (res.type === "opaque" || res.type === "opaqueredirect") return "opaque response (no-cors)";
  if (res.status === 204 || res.status === 304) return "no body";
  if (!TEXT_TYPES.test(type)) return `non-text body (${type || "no content-type"})`;
  if (length > MAX_READ_BYTES) return `large body (${formatBytes(length)}), not read`;
  return undefined;
}

/** Injects `traceparent` (W3C) into same-origin requests if there is an active, enabled trace. */
function withTraceparent({ entry, input, init, headers }: TraceparentParams) {
  const trace = state.activeTrace;
  if (!trace || !state.propagateTrace || !isSameOrigin(entry.url) || headers.has("traceparent"))
    return { input, init };
  const value = `00-${trace.w3cTraceId}-${randomHex(SPAN_ID_HEX_LENGTH)}-${TRACE_FLAGS_SAMPLED}`;
  headers.set("traceparent", value);
  entry.requestHeaders.traceparent = value;
  if (typeof Request !== "undefined" && input instanceof Request && !init)
    return { input: new Request(input, { headers }), init };
  return { input, init: { ...init, headers } };
}

// ---------- XMLHttpRequest ----------

type XhrMeta = { method: string; url: string; headers: Record<string, string> };
const xhrMeta = new WeakMap<XMLHttpRequest, XhrMeta>();

function patchXhr(): void {
  if (typeof XMLHttpRequest === "undefined") return;
  const proto = XMLHttpRequest.prototype;
  const { open, send, setRequestHeader } = proto;

  proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    xhrMeta.set(this, { method, url: String(url), headers: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (open as any).call(this, method, url, ...rest);
  } as typeof proto.open;

  proto.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const meta = xhrMeta.get(this);
    if (meta) meta.headers[name.toLowerCase()] = value;
    return setRequestHeader.call(this, name, value);
  };

  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = xhrMeta.get(this);
    const entry = meta ? begin({ kind: "xhr", method: meta.method, url: meta.url, headers: meta.headers, body }) : null;
    if (entry) watchXhr(this, entry);
    return send.call(this, body);
  };
}

function watchXhr(xhr: XMLHttpRequest, entry: NetworkEntry): void {
  let failure: string | undefined;
  xhr.addEventListener("error", () => (failure = "network error"));
  xhr.addEventListener("timeout", () => (failure = "timeout"));
  xhr.addEventListener("abort", () => (failure = "aborted"));
  xhr.addEventListener("loadend", () => {
    entry.end = performance.now();
    entry.status = xhr.status;
    entry.statusText = xhr.statusText;
    entry.responseHeaders = parseRawHeaders(xhr.getAllResponseHeaders());
    if (failure) {
      entry.error = failure;
      finish(entry);
      return;
    }
    entry.responseBody = xhrBody(xhr, entry);
    finish(entry);
  });
}

function xhrBody(xhr: XMLHttpRequest, entry: NetworkEntry): string | undefined {
  try {
    if (xhr.responseType === "" || xhr.responseType === "text") return clip(xhr.responseText, MAX_BODY);
    if (xhr.responseType === "json") return clip(JSON.stringify(xhr.response), MAX_BODY);
    entry.responseNote = `responseType=${xhr.responseType}`;
  } catch (err) {
    entry.responseNote = errorText(err);
  }
  return undefined;
}

// ---------- sendBeacon ----------

function patchBeacon(): void {
  if (typeof navigator === "undefined" || !navigator.sendBeacon) return;
  const original = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
    const entry = begin({ kind: "beacon", method: BEACON_METHOD, url: String(url), headers: {}, body: data });
    const queued = original(url, data);
    if (entry) {
      entry.responseNote = queued ? "beacon queued (no response)" : "the browser rejected the beacon";
      if (!queued) entry.error = "rejected";
      finish(entry);
    }
    return queued;
  };
}

// ---------- Queries ----------

export function allRequests(): readonly NetworkEntry[] {
  return entries.values();
}

export function pendingRequests(): NetworkEntry[] {
  return entries.values().filter((e) => !e.done);
}

export function lastRequestSeq(): number {
  return nextId.current();
}

export function requestsSince(seq: number): NetworkEntry[] {
  return entries.values().filter((e) => nextId.seq(e.id) > seq);
}

export function isFailed(e: NetworkEntry): boolean {
  return Boolean(e.error) || (e.status !== undefined && (e.status >= 400 || e.status === 0));
}

export async function listRequests(filter: RequestFilter = {}): Promise<string> {
  const matches = filterRequests(filter);
  const limit = clampLimit(filter.limit, DEFAULT_LIST_LIMIT);
  const shown = matches.slice(-limit);
  const lines = await Promise.all(shown.map(async (e) => formatLine(e, await topFrames(e))));

  const header = `${matches.length} request(s)${matches.length > shown.length ? `, showing the last ${shown.length}` : ""}. Details with network_request {id}.`;
  const out = [header, ...lines];
  const early = earlyRequests();
  if (early.length && !filter.since) out.push("", `Before devtools was installed (timing only): ${early.join(" · ")}`);
  if (!matches.length) out.push("(no captured requests match this filter)");
  return limitOutput(out.join("\n"));
}

function filterRequests({ url, method, status, since }: RequestFilter): NetworkEntry[] {
  const sinceSeq = since ? nextId.seq(since) : 0;
  return entries.values().filter(
    (e) =>
      (!url || e.url.toLowerCase().includes(url.toLowerCase())) &&
      (!method || e.method === method.toUpperCase()) &&
      (!status || matchesStatus(e, status)) &&
      nextId.seq(e.id) > sinceSeq,
  );
}

function matchesStatus(e: NetworkEntry, status: string): boolean {
  if (status === "failed") return isFailed(e);
  if (status === "pending") return !e.done;
  const cls = /^([1-5])xx$/.exec(status)?.[1];
  if (cls) return e.status !== undefined && Math.floor(e.status / 100) === Number(cls);
  return String(e.status) === status;
}

async function topFrames(e: NetworkEntry): Promise<Frame[]> {
  return resolveFrames(e.initiator.slice(0, LISTED_FRAMES));
}

export function formatLine(e: NetworkEntry, frames: Frame[] = e.initiator.slice(0, LISTED_FRAMES)): string {
  const outcome = e.error
    ? `✗ ${e.error}`
    : e.status !== undefined
      ? `→ ${e.status}${e.statusText ? ` ${e.statusText}` : ""}`
      : "… pending";
  const parts = [e.id, e.method, displayUrl(e.url), outcome, duration(e), `[${e.kind}]`];
  const correlation = correlationIds(e);
  if (correlation) parts.push(correlation);
  if (e.traceId) parts.push(`(trace ${e.traceId})`);
  const line = parts.join(" ");
  return frames.length ? `${line} ← ${formatFrames(frames)}` : line;
}

export async function requestDetail(id: string): Promise<string> {
  const e = entries.values().find((x) => x.id === id);
  if (!e) throw new Error(`Request ${id} does not exist (the last ${MAX_ENTRIES} are kept).`);

  const contentType = e.responseHeaders?.["content-type"] ?? "";
  const reqType = e.requestHeaders["content-type"] ?? "";
  const frames = await resolveFrames(e.initiator);
  const out = [
    `${e.id} ${e.method} ${redactUrl(e.url)} [${e.kind}]`,
    `Status: ${e.error ? `error: ${e.error}` : `${e.status ?? "pending"} ${e.statusText ?? ""}`.trim()}`,
    `Start: +${Math.round(e.start)}ms since load · ${duration(e)}`,
    ...timingBreakdown(e),
    e.traceId ? `Trace: ${e.traceId}` : "",
    "",
    "Called from:",
    frames.length ? frames.map((f) => `  ${formatFrames([f])}`).join("\n") : "  (no app frames: library or code loaded before installation)",
    "",
    "Request headers:",
    formatHeaders(e.requestHeaders),
    e.requestBody !== undefined ? `\nRequest body:\n${clip(redactBody(e.requestBody, reqType), SHOW_BODY)}` : "",
    "",
    "Response headers:",
    e.responseHeaders ? formatHeaders(e.responseHeaders) : "  (no response)",
    isCrossOrigin(e.url) ? "  (cross-origin: only headers exposed by CORS are visible)" : "",
    "",
    "Response body:",
    e.responseBody !== undefined
      ? clip(redactBody(e.responseBody, contentType), SHOW_BODY * 2)
      : `  (${e.responseNote ?? (e.done ? "empty" : "pending")})`,
  ];
  return limitOutput(out.filter((l) => l !== "").join("\n").replace(/\n{3,}/g, "\n\n"));
}

function formatHeaders(headers: Record<string, string>): string {
  const entries = Object.entries(redactHeaders(headers));
  return entries.length ? entries.map(([k, v]) => `  ${k}: ${clip(v, HEADER_VALUE_LIMIT)}`).join("\n") : "  (none)";
}

export function correlationIds(e: NetworkEntry): string {
  const headers = e.responseHeaders ?? {};
  const found = CORRELATION_HEADERS.filter((h) => headers[h]).map((h) => `${h}=${clip(headers[h]!, CORRELATION_VALUE_LIMIT)}`);
  return found.join(" ");
}

/** Resource Timing breakdown (DNS, connection, TTFB, download, size). */
function timingBreakdown(e: NetworkEntry): string[] {
  const timing = performance
    .getEntriesByName(e.url, "resource")
    .filter((t): t is PerformanceResourceTiming => "responseStart" in t)
    .find((t) => Math.abs(t.startTime - e.start) < TIMING_MATCH_TOLERANCE_MS);
  if (!timing) return [];
  const ms = (a: number, b: number) => (a > 0 && b > 0 ? `${Math.round(b - a)}ms` : "?");
  const parts = [
    `queue/stall ${ms(timing.startTime, timing.domainLookupStart || timing.fetchStart)}`,
    `DNS ${ms(timing.domainLookupStart, timing.domainLookupEnd)}`,
    `connection ${ms(timing.connectStart, timing.connectEnd)}`,
    `server wait (TTFB) ${ms(timing.requestStart, timing.responseStart)}`,
    `download ${ms(timing.responseStart, timing.responseEnd)}`,
  ];
  const size = timing.transferSize ? ` · transferred ${formatBytes(timing.transferSize)}` : timing.decodedBodySize ? " · from cache" : "";
  return [`Timing: ${parts.join(" · ")}${size}`];
}

function earlyRequests(): string[] {
  if (!installedAt) return [];
  return performance
    .getEntriesByType("resource")
    .filter(
      (t): t is PerformanceResourceTiming =>
        t.startTime < installedAt &&
        ["fetch", "xmlhttprequest", "beacon"].includes((t as PerformanceResourceTiming).initiatorType),
    )
    .slice(-MAX_EARLY_REQUESTS)
    .map((t) => `${displayUrl(t.name)} ${Math.round(t.duration)}ms`);
}

// ---------- Helpers ----------

function describeBody(body: unknown): string | undefined {
  if (body == null) return undefined;
  if (typeof body === "string") return clip(body, MAX_BODY);
  if (body instanceof URLSearchParams) return clip(body.toString(), MAX_BODY);
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const parts = [...body.entries()].map(([k, v]) =>
      typeof v === "string" ? `${k}=${v}` : `${k}=[File ${(v as File).name} ${formatBytes((v as File).size)}]`,
    );
    return clip(`[FormData] ${parts.join("&")}`, MAX_BODY);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) return `[Blob ${body.type || "?"} ${formatBytes(body.size)}]`;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[binary ${formatBytes((body as ArrayBuffer).byteLength)}]`;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return "[stream]";
  if (typeof Document !== "undefined" && body instanceof Document) return "[Document]";
  return `[${Object.prototype.toString.call(body)}]`;
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => (out[key] = value));
  return out;
}

function parseRawHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

function absoluteUrl(url: string): string {
  try {
    return new URL(url, location.href).href;
  } catch {
    return url;
  }
}

function isSameOrigin(url: string): boolean {
  try {
    return new URL(url).origin === location.origin;
  } catch {
    return false;
  }
}

function isCrossOrigin(url: string): boolean {
  return /^https?:/.test(url) && !isSameOrigin(url);
}

/** Path for same-origin, full URL for the rest; always redacted. */
export function displayUrl(url: string): string {
  let shown = url;
  try {
    const u = new URL(url);
    if (u.origin === location.origin) shown = `${u.pathname}${u.search}`;
  } catch {
    // Relative or invalid URL.
  }
  return clip(redactUrl(shown), DISPLAY_URL_LIMIT);
}

/** Short line for a failed request: `r12 POST /api → 500`. */
export function formatFailed(e: NetworkEntry): string {
  return `${e.id} ${e.method} ${displayUrl(e.url)} → ${e.error ?? e.status}`;
}

export function duration(e: NetworkEntry): string {
  if (e.end === undefined) return `${Math.round(performance.now() - e.start)}ms (in progress)`;
  return `${Math.round(e.end - e.start)}ms`;
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function randomHex(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length / 2));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newW3cTraceId(): string {
  return randomHex(W3C_TRACE_ID_HEX_LENGTH);
}

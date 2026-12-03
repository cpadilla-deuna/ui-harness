// Traceability of an interaction: while a trace is active, network,
// console, timers, storage, IndexedDB, navigation, DOM and React renders are
// recorded on a timeline with the stack of whoever originated them.

import { ROOT_ATTR } from "../browser/snapshot";
import { errorMessage } from "../../shared/errors";
import { MAX_WAIT_MS } from "../../shared/types";
import { RingBuffer, idGenerator } from "./buffer";
import { on } from "./bus";
import { logText } from "./console";
import { nativeSetTimeout } from "./native";
import {
  allRequests,
  correlationIds,
  displayUrl,
  duration,
  formatFailed,
  isFailed,
  newW3cTraceId,
  requestDetail,
  type NetworkEntry,
} from "./network";
import { cssPath, describeNode, limitOutput, oneLine } from "./serialize";
import { formatFrames, resolveFrames, type Frame } from "./stack";
import { state, type ActiveTrace } from "./state";

export type TraceEventKind =
  | "event"
  | "request"
  | "response"
  | "console"
  | "timer"
  | "storage"
  | "idb"
  | "nav"
  | "dom"
  | "render";

export type TraceEvent = {
  t: number;
  kind: TraceEventKind;
  text: string;
  frames: Frame[];
  /** Extra lines computed asynchronously (handlers + JSX location). */
  details?: Promise<string[]>;
};

type DomSummary = {
  added: Map<string, { count: number; samples: Set<string> }>;
  removed: Map<string, { count: number; samples: Set<string> }>;
  text: { where: string; before: string; after: string }[];
  attrs: Map<string, { before: string | null; after: string | null }>;
};

export type Trace = ActiveTrace & {
  label: string;
  start: number;
  end?: number;
  endReason?: string;
  events: TraceEvent[];
  dropped: number;
  pendingRequests: Set<string>;
  pendingTimers: Set<number>;
  lastActivity: number;
  requestIds: string[];
  renders: Map<string, number>;
  commits: number;
  dom: DomSummary;
  observer?: MutationObserver;
};

export type TraceSection = "timeline" | "requests" | "dom" | "renders" | "all";

const MAX_EVENTS = 400;
const QUIET_MS = 500;
const MIN_TRACE_MS = 300;
const DEFAULT_TIMEOUT = 10_000;
const MIN_TIMEOUT = 500;
const MANUAL_MAX_MS = 120_000;
const MANUAL_MAX_REASON = "2 min limit";
const POLL_MS = 50;
const SAMPLE_TEXT = 60;
const MAX_FRAMES_PER_EVENT = 4;
const MAX_DOM_TEXT_CHANGES = 30;
const MAX_DOM_ATTR_CHANGES = 40;
const MAX_NODE_SAMPLES = 3;
const MAX_RENDER_NAMES = 8;
const MAX_TRACE_REQUESTS_SHOWN = 10;
const TIMELINE_RENDER_LIMIT = 12;
const TIMELINE_DOM_LIMIT = 8;
const FULL_DOM_LIMIT = 50;
const FULL_RENDER_LIMIT = 100;
const FULL_OUTPUT_LIMIT = 16_000;
const CONSOLE_TEXT_LIMIT = 300;
const TIMELINE_DETAIL_INDENT = 17;
const TIMELINE_TIME_WIDTH = 8;
const TIMELINE_KIND_WIDTH = 9;

const MAX_TRACES = 10;

const traces = new RingBuffer<Trace>(MAX_TRACES);
const nextId = idGenerator("t");
let reactConnected = false;

/** The active trace lives in `state` (the capturers read it too); here, with its full type. */
function current(): Trace | null {
  return state.activeTrace as Trace | null;
}

export function activeTrace(): Trace | null {
  return current();
}

export function markReactConnected(): void {
  reactConnected = true;
}

// ---------- Lifecycle ----------

export function startTrace(label: string): Trace {
  const running = current();
  if (running) throw new Error(`A trace is already active (${running.id}); stop it with trace_stop.`);
  const now = performance.now();
  const trace: Trace = {
    id: nextId(),
    w3cTraceId: newW3cTraceId(),
    label,
    start: now,
    events: [],
    dropped: 0,
    pendingRequests: new Set(),
    pendingTimers: new Set(),
    lastActivity: now,
    requestIds: [],
    renders: new Map(),
    commits: 0,
    dom: { added: new Map(), removed: new Map(), text: [], attrs: new Map() },
  };
  trace.observer = observeDom(trace);
  state.activeTrace = trace;
  traces.push(trace);
  // Forgotten manual recordings: stop automatically.
  nativeSetTimeout(() => {
    if (current() === trace) stopTrace(trace.id, MANUAL_MAX_REASON);
  }, MANUAL_MAX_MS);
  return trace;
}

export function stopTrace(id?: string, reason = "stopped"): Trace {
  const trace = id ? findTrace(id) : current();
  if (!trace) throw new Error(id ? `Trace ${id} does not exist.` : "No trace is active.");
  if (trace.end !== undefined) return trace;
  trace.end = performance.now();
  trace.endReason = reason;
  trace.observer?.disconnect();
  if (current() === trace) state.activeTrace = null;
  return trace;
}

export interface TraceActionParams {
  label: string;
  action: () => void | Promise<void>;
  timeoutMs?: number;
}

/** Runs `action` inside a trace and waits for the page to become idle. */
export async function traceAction({ label, action, timeoutMs }: TraceActionParams): Promise<Trace> {
  const trace = startTrace(label);
  const timeout = Math.min(Math.max(timeoutMs ?? DEFAULT_TIMEOUT, MIN_TIMEOUT), MAX_WAIT_MS);
  try {
    await action();
  } catch (err) {
    record({ kind: "event", text: `the action threw: ${errorMessage(err)}` });
  }
  const reason = await waitForQuiet(trace, timeout);
  return stopTrace(trace.id, reason);
}

function waitForQuiet(trace: Trace, timeout: number): Promise<string> {
  return new Promise((resolve) => {
    const check = () => {
      const now = performance.now();
      if (trace.end !== undefined) return resolve(trace.endReason ?? "stopped");
      if (now - trace.start >= timeout) return resolve(`timeout ${timeout}ms`);
      const idle =
        trace.pendingRequests.size === 0 &&
        trace.pendingTimers.size === 0 &&
        now - trace.lastActivity >= QUIET_MS &&
        now - trace.start >= MIN_TRACE_MS;
      if (idle) return resolve("idle");
      nativeSetTimeout(check, POLL_MS);
    };
    nativeSetTimeout(check, POLL_MS);
  });
}

function findTrace(id: string): Trace | undefined {
  return traces.values().find((t) => t.id === id);
}

// ---------- Recording ----------

export interface RecordParams {
  kind: TraceEventKind;
  text: string;
  frames?: Frame[];
  details?: Promise<string[]>;
}

/** Records an event in the active trace (no-op if none). */
export function record({ kind, text, frames = [], details }: RecordParams): void {
  const trace = current();
  if (!trace) return;
  const now = performance.now();
  trace.lastActivity = now;
  if (trace.events.length >= MAX_EVENTS) {
    trace.dropped++;
    return;
  }
  trace.events.push({ t: now - trace.start, kind, text, frames: frames.slice(0, MAX_FRAMES_PER_EVENT), details });
}

export function touch(): void {
  const trace = current();
  if (trace) trace.lastActivity = performance.now();
}

export function trackTimer(id: number): void {
  current()?.pendingTimers.add(id);
}

export function untrackTimer(id: number): void {
  for (const t of traces.values()) t.pendingTimers.delete(id);
}

export function recordCommit(rendered: string[]): void {
  const trace = current();
  if (!trace || !rendered.length) return;
  trace.commits++;
  for (const name of rendered) trace.renders.set(name, (trace.renders.get(name) ?? 0) + 1);
  const counts = countNames(rendered);
  const shown = counts.slice(0, MAX_RENDER_NAMES).join(", ");
  const more = counts.length > MAX_RENDER_NAMES ? ` +${counts.length - MAX_RENDER_NAMES}` : "";
  record({ kind: "render", text: `commit #${trace.commits}: ${shown}${more}` });
}

function countNames(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts.entries()].map(([n, c]) => (c > 1 ? `${n}×${c}` : n));
}

/** Network and console events arrive via the bus. */
export function installTraceListeners(): void {
  on("requestStart", (entry) => {
    const trace = current();
    if (!trace) return;
    trace.pendingRequests.add(entry.id);
    trace.requestIds.push(entry.id);
    record({ kind: "request", text: `→ ${entry.id} ${entry.kind} ${entry.method} ${displayUrl(entry.url)}`, frames: entry.initiator });
  });
  on("requestEnd", (entry) => {
    for (const t of traces.values()) {
      if (!t.pendingRequests.delete(entry.id)) continue;
      if (t === current()) record({ kind: "response", text: `← ${entry.id} ${outcome(entry)}` });
    }
  });
  on("log", (entry) => {
    if (!current()) return;
    const source = entry.source !== "console" ? ` [${entry.source}]` : "";
    record({ kind: "console", text: `${entry.level}${source}: ${logText(entry, CONSOLE_TEXT_LIMIT)}`, frames: entry.frames });
  });
}

function outcome(e: NetworkEntry): string {
  if (e.error) return `✗ ${e.error} ${duration(e)}`;
  const ids = correlationIds(e);
  return `${e.status} ${duration(e)}${ids ? ` ${ids}` : ""}`;
}

// ---------- DOM ----------

function observeDom(trace: Trace): MutationObserver | undefined {
  if (typeof MutationObserver === "undefined") return undefined;
  const observer = new MutationObserver((mutations) => {
    if (current() !== trace) return;
    let added = 0;
    let removed = 0;
    let texts = 0;
    let attrs = 0;
    // cssPath walks ancestors and siblings: compute it once per element and batch.
    const paths = new Map<Element, string>();
    const pathOf = (el: Element) => paths.get(el) ?? paths.set(el, cssPath(el)).get(el)!;
    for (const m of mutations) {
      const target = m.target instanceof Element ? m.target : m.target.parentElement;
      if (!target || target.closest(`[${ROOT_ATTR}]`)) continue;
      if (m.type === "attributes" && m.attributeName?.startsWith("data-uih")) continue;
      if (m.type === "childList") {
        added += tally({ map: trace.dom.added, where: pathOf(target), nodes: m.addedNodes });
        removed += tally({ map: trace.dom.removed, where: pathOf(target), nodes: m.removedNodes });
        continue;
      }
      if (m.type === "characterData") {
        texts++;
        if (trace.dom.text.length < MAX_DOM_TEXT_CHANGES)
          trace.dom.text.push({
            where: pathOf(target),
            before: oneLine(m.oldValue ?? "", SAMPLE_TEXT),
            after: oneLine(m.target.textContent ?? "", SAMPLE_TEXT),
          });
        continue;
      }
      if (m.type === "attributes" && m.attributeName) {
        const after = target.getAttribute(m.attributeName);
        // React rewrites attributes without a real change (e.g. name="" → no name).
        if ((m.oldValue ?? "") === (after ?? "")) continue;
        attrs++;
        const key = `${pathOf(target)} [${m.attributeName}]`;
        const prev = trace.dom.attrs.get(key);
        if (trace.dom.attrs.size < MAX_DOM_ATTR_CHANGES || prev)
          trace.dom.attrs.set(key, { before: prev?.before ?? m.oldValue, after });
      }
    }
    if (added || removed || texts || attrs) {
      const parts = [added && `+${added} node(s)`, removed && `-${removed} node(s)`, texts && `${texts} text(s)`, attrs && `${attrs} attribute(s)`];
      record({ kind: "dom", text: parts.filter(Boolean).join(" · ") });
    }
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
    attributes: true,
    attributeOldValue: true,
  });
  return observer;
}

interface TallyParams {
  map: DomSummary["added"];
  where: string;
  nodes: NodeList;
}

function tally({ map, where, nodes }: TallyParams): number {
  let count = 0;
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) continue;
    if (node instanceof Element && node.hasAttribute(ROOT_ATTR)) continue;
    count++;
    const agg = map.get(where) ?? { count: 0, samples: new Set<string>() };
    agg.count++;
    if (agg.samples.size < MAX_NODE_SAMPLES) agg.samples.add(sampleNode(node));
    map.set(where, agg);
  }
  return count;
}

function sampleNode(node: Node): string {
  const text = node instanceof Element ? oneLine(node.textContent ?? "", SAMPLE_TEXT) : "";
  return `${describeNode(node)}${text ? ` "${text}"` : ""}`;
}

// ---------- Output ----------

export async function formatTrace(traceOrId: Trace | string, section: TraceSection = "timeline"): Promise<string> {
  const trace = typeof traceOrId === "string" ? findTrace(traceOrId) : traceOrId;
  if (!trace) throw new Error(`Trace ${String(traceOrId)} does not exist (the last ${MAX_TRACES} are kept).`);
  const parts: string[] = [];
  if (section === "timeline" || section === "all") parts.push(...(await timeline(trace)));
  if (section === "requests" || section === "all") parts.push(...(await requestsSection(trace)));
  if (section === "dom" || section === "all") parts.push(...domSection(trace, FULL_DOM_LIMIT));
  if (section === "renders" || section === "all") parts.push(...rendersSection(trace, FULL_RENDER_LIMIT));
  return limitOutput(parts.join("\n"), section === "all" ? FULL_OUTPUT_LIMIT : undefined);
}

async function timeline(trace: Trace): Promise<string[]> {
  const duration = ((trace.end ?? performance.now()) - trace.start) / 1000;
  const status = trace.end === undefined ? "IN PROGRESS" : `ended by ${trace.endReason}`;
  const lines = [`trace ${trace.id} · ${trace.label} · ${duration.toFixed(2)}s · ${status}`];

  const resolved = await Promise.all(
    trace.events.map(async (e) => ({
      e,
      frames: e.frames.length ? await resolveFrames(e.frames) : [],
      // Handler/JSX lookup is best-effort: a failure only drops the extra lines.
      details: e.details ? await e.details.catch(() => []) : [],
    })),
  );
  for (const { e, frames, details } of resolved) {
    const at = `+${Math.round(e.t)}ms`.padEnd(TIMELINE_TIME_WIDTH);
    const origin = frames.length ? `  ← ${formatFrames(frames)}` : "";
    lines.push(`${at}${e.kind.padEnd(TIMELINE_KIND_WIDTH)}${e.text}${origin}`);
    for (const d of details) lines.push(`${" ".repeat(TIMELINE_DETAIL_INDENT)}${d}`);
  }
  if (!trace.events.length) lines.push("(nothing observable happened: no requests, logs, timers, storage or DOM changes)");
  if (trace.dropped) lines.push(`… ${trace.dropped} more event(s) not recorded (limit ${MAX_EVENTS})`);

  lines.push("", ...rendersSection(trace, TIMELINE_RENDER_LIMIT), ...domSection(trace, TIMELINE_DOM_LIMIT), ...errorsSection(trace), ...pendingSection(trace));
  lines.push("", `Details: trace_get {id: "${trace.id}", section: requests|dom|renders|all} · network_request {id}`);
  return lines;
}

function rendersSection(trace: Trace, max: number): string[] {
  if (!reactConnected)
    return trace.commits
      ? []
      : ["React renders: not detected (no React commits seen; the page may not use React, or react-dom loaded before the harness)."];
  if (!trace.renders.size) return [`React renders: none (${trace.commits} commits).`];
  const sorted = [...trace.renders.entries()].sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, max).map(([n, c]) => `${n}×${c}`);
  return [`React renders (${trace.commits} commits): ${shown.join(", ")}${sorted.length > max ? ` +${sorted.length - max} more` : ""}`];
}

function domSection(trace: Trace, max: number): string[] {
  const { added, removed, text, attrs } = trace.dom;
  if (!added.size && !removed.size && !text.length && !attrs.size) return ["DOM: no changes."];
  const lines = ["DOM:"];
  const groups = (label: string, map: DomSummary["added"]) =>
    [...map.entries()].slice(0, max).map(([where, { count, samples }]) => `  ${label}${count} in ${where}: ${[...samples].join(", ")}`);
  lines.push(...groups("+", added), ...groups("-", removed));
  lines.push(...text.slice(0, max).map((t) => `  text in ${t.where}: "${t.before}" → "${t.after}"`));
  lines.push(...[...attrs.entries()].slice(0, max).map(([k, v]) => `  ${k}: ${JSON.stringify(v.before)} → ${JSON.stringify(v.after)}`));
  return lines;
}

function errorsSection(trace: Trace): string[] {
  const errors = trace.events.filter((e) => e.kind === "console" && e.text.startsWith("error"));
  const failed = allRequests().filter((r) => trace.requestIds.includes(r.id) && isFailed(r));
  if (!errors.length && !failed.length) return ["Errors: none."];
  return [
    "Errors:",
    ...errors.map((e) => `  ${e.text}`),
    ...failed.map((r) => `  ${formatFailed(r)}`),
  ];
}

function pendingSection(trace: Trace): string[] {
  const out: string[] = [];
  if (trace.pendingRequests.size) out.push(`Requests still pending at close: ${[...trace.pendingRequests].join(", ")}`);
  if (trace.pendingTimers.size) out.push(`Timers still pending at close: ${trace.pendingTimers.size}`);
  return out;
}

async function requestsSection(trace: Trace): Promise<string[]> {
  if (!trace.requestIds.length) return ["", "Requests: none."];
  const details = await Promise.all(trace.requestIds.slice(0, MAX_TRACE_REQUESTS_SHOWN).map((id) => requestDetail(id).catch((e) => `${id}: ${String(e)}`)));
  return ["", `Trace requests (${trace.requestIds.length}):`, ...details.flatMap((d) => [d, "---"])];
}

export function traceList(): string {
  const all = traces.values();
  if (!all.length) return "No traces.";
  return all
    .map((t) => `${t.id} · ${t.label} · ${t.events.length} events · ${t.end === undefined ? "IN PROGRESS" : t.endReason}`)
    .join("\n");
}

// Runs in the page the browser tools that Claude invokes on the server.

import { listLogs } from "../devtools/console";
import { evaluate } from "../devtools/evaluate";
import { inspectElement } from "../devtools/inspect";
import { listRequests, requestDetail } from "../devtools/network";
import { performanceReport, type PerfSection } from "../devtools/performance";
import { screenshot } from "../devtools/screenshot";
import { debugDelta, debugMark } from "../devtools/stats";
import { readStorage, type StorageArea } from "../devtools/storage";
import { formatTrace, startTrace, stopTrace, traceAction, traceList, type TraceSection } from "../devtools/trace";
import { waitFor } from "../devtools/wait";
import { lookup } from "../../shared/dispatch";
import type { ActionTool, BrowserOutput, BrowserTool, QueryTool, ToolInput, UIAction } from "../../shared/types";
import {
  assertEnabled,
  flash,
  focusedElement,
  isTextField,
  pressKey,
  realisticClick,
  setEditableText,
  setNativeValue,
  settle,
} from "./dom";
import { findByRef, takeSnapshot } from "./snapshot";

type Actions = Record<string, UIAction>;
type ScrollDirection = "up" | "down" | "top" | "bottom";
/** Runs the action and returns a summary of what it did. */
type ActionHandler = (args: ToolInput, actions: Actions) => string | Promise<string>;
/** Returns the full output of a query. */
type QueryHandler = (args: ToolInput) => string | BrowserOutput | Promise<string | BrowserOutput>;

const SCROLL_PAGE_RATIO = 0.8;

interface BrowserCallParams {
  tool: BrowserTool;
  args: ToolInput;
  actions: Actions;
}

/** Returns what Claude will see as the tool result. */
export async function executeBrowserCall({ tool, args, actions }: BrowserCallParams): Promise<BrowserOutput> {
  const query = lookup(QUERIES, tool);
  if (query) {
    const out = await query(args);
    return typeof out === "string" ? { text: out } : out;
  }

  const handler = lookup(ACTIONS, tool);
  if (!handler) throw new Error(`Unknown tool: ${tool}`);

  const mark = debugMark();
  const summary = await handler(args, actions);
  await settle();
  const delta = await debugDelta(mark);
  return { text: [summary, delta, takeSnapshot()].filter(Boolean).join("\n\n") };
}

const ACTIONS: Record<ActionTool, ActionHandler> = {
  click({ ref }) {
    const el = enabledTarget(ref);
    clickElement(el);
    return `Clicked ${ref}.`;
  },

  fill({ ref, value }) {
    const el = enabledTarget(ref);
    const text = String(value ?? "");
    if (!isTextField(el) && !el.isContentEditable) throw new Error(`${ref} is not an editable field.`);
    flash(el);
    el.focus({ preventScroll: true });
    writeText(el, text);
    return `Typed "${text}" into ${ref}.`;
  },

  select({ ref, value }) {
    const el = enabledTarget(ref);
    if (!(el instanceof HTMLSelectElement)) throw new Error(`${ref} is not a <select>.`);
    const wanted = String(value ?? "");
    const option = [...el.options].find((o) => o.value === wanted || o.text.trim() === wanted);
    if (!option) throw new Error(`No option "${wanted}" in ${ref}.`);
    flash(el);
    setNativeValue(el, option.value);
    return `Selected "${option.text.trim()}" in ${ref}.`;
  },

  press({ ref, key }) {
    const name = String(key ?? "");
    pressKey(ref ? target(ref) : focusedElement(), name);
    return `Key ${name} pressed.`;
  },

  scroll({ ref, direction }) {
    if (ref) {
      target(ref).scrollIntoView({ block: "center" });
      return `${ref} scrolled into view.`;
    }
    const dir = (direction as ScrollDirection | undefined) ?? "down";
    scrollPage(dir);
    return `Scroll ${dir}.`;
  },

  navigate({ path }) {
    const url = new URL(String(path ?? "/"), location.href);
    if (url.origin !== location.origin)
      throw new Error("Navigation is only allowed within the same origin.");
    // pushState keeps the harness alive (SPA); a reload would end the session.
    history.pushState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
    return `Navigated to ${url.pathname}${url.search}${url.hash}.`;
  },

  async run_action({ name, args }, actions) {
    const actionName = String(name ?? "");
    const action = actions[actionName];
    if (!action) throw new Error(`Action "${actionName}" does not exist.`);
    const result = await action.run((args as ToolInput | undefined) ?? {});
    const done = `Action ${actionName} executed.`;
    return result === undefined ? done : `${done} Result: ${JSON.stringify(result)}`;
  },

  async trace_action({ ref, action, key, timeoutMs }) {
    const kind = String(action ?? "click");
    const el = kind === "press" && !ref ? focusedElement() : enabledTarget(ref);
    const label = `${kind}${key ? ` ${String(key)}` : ""} ${ref ?? "focus"}`;
    const trace = await traceAction({ label, action: () => runTracedAction({ el, kind, key: String(key ?? "Enter") }), timeoutMs: num(timeoutMs) });
    return formatTrace(trace);
  },
};

const QUERIES: Record<QueryTool, QueryHandler> = {
  snapshot: () => takeSnapshot(),

  network_requests: ({ url, method, status, since, limit }) =>
    listRequests({ url: str(url), method: str(method), status: str(status), since: str(since), limit: num(limit) }),

  network_request: ({ id }) => requestDetail(String(id ?? "")),

  console_logs: ({ level, search, since, limit }) =>
    listLogs({ level: str(level), search: str(search), since: str(since), limit: num(limit) }),

  storage: ({ area, key, db, store, limit }) =>
    readStorage({ area: str(area) as StorageArea | undefined, key: str(key), db: str(db), store: str(store), limit: num(limit) }),

  performance: ({ section, type }) => performanceReport(str(section) as PerfSection | undefined, str(type)),

  inspect: ({ ref, react }) => inspectElement({ ref: String(ref ?? ""), includeReact: react !== false }),

  evaluate: ({ code }) => evaluate(String(code ?? "")),

  screenshot: ({ ref }) => screenshot(str(ref)),

  wait_for: ({ text, ref, gone, networkIdle, timeoutMs }) =>
    waitFor({ text: str(text), ref: str(ref), gone: gone === true, networkIdle: networkIdle === true, timeoutMs: num(timeoutMs) }),

  trace_start: ({ label }) => {
    const trace = startTrace(str(label) ?? "trace manual");
    return `Trace ${trace.id} started. Interact with the page (or ask the user to do so), then trace_stop {id: "${trace.id}"}.`;
  },

  trace_stop: ({ id }) => formatTrace(stopTrace(str(id))),

  trace_get: ({ id, section }) => (id ? formatTrace(String(id), str(section) as TraceSection | undefined) : traceList()),
};

function clickElement(el: HTMLElement): void {
  el.scrollIntoView({ block: "center" });
  flash(el);
  realisticClick(el);
}

interface TracedActionParams {
  el: HTMLElement;
  kind: string;
  key: string;
}

type TracedActionRunner = (target: { el: HTMLElement; key: string }) => void;

const TRACED_ACTIONS: Record<string, TracedActionRunner> = {
  click: ({ el }) => clickElement(el),
  press: ({ el, key }) => pressKey(el, key),
  submit: ({ el }) => submitForm(el),
};

function runTracedAction({ el, kind, key }: TracedActionParams): void {
  const run = lookup(TRACED_ACTIONS, kind);
  if (!run) throw new Error(`Unsupported action in trace_action: ${kind}`);
  run({ el, key });
}

function submitForm(el: HTMLElement): void {
  const form = el instanceof HTMLFormElement ? el : (el as HTMLInputElement).form ?? el.closest("form");
  if (!form) throw new Error("The element is not inside a <form>.");
  flash(form);
  form.requestSubmit();
}

function writeText(el: HTMLElement, text: string): void {
  if (isTextField(el)) {
    setNativeValue(el, text);
    return;
  }
  setEditableText(el, text);
}

function target(ref: unknown): HTMLElement {
  if (typeof ref !== "string" || !ref) throw new Error("Missing `ref`.");
  return findByRef(ref);
}

function enabledTarget(ref: unknown): HTMLElement {
  const el = target(ref);
  assertEnabled(el);
  return el;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function scrollPage(direction: ScrollDirection): void {
  const page = window.innerHeight * SCROLL_PAGE_RATIO;
  const moves: Record<ScrollDirection, () => void> = {
    up: () => window.scrollBy(0, -page),
    down: () => window.scrollBy(0, page),
    top: () => window.scrollTo(0, 0),
    bottom: () => window.scrollTo(0, document.body.scrollHeight),
  };
  (moves[direction] ?? moves.down)();
}

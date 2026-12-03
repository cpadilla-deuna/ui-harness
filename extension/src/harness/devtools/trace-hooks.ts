// Patches that feed the trace: timers, Web Storage, IndexedDB, history,
// native listeners, user events and React commits. Outside a trace they are
// practically no-ops (only an `activeTrace()` check).

import { REF_ATTR, ROOT_ATTR } from "../browser/snapshot";
import { nativeClearTimeout } from "./native";
import { componentChain, fiberOf, handlersFor, jsxLocation, nearestComponent, renderedComponents, type Fiber } from "./react";
import { redactEntry } from "./redact";
import { clip, cssPath, describeNode, oneLine, safeJson } from "./serialize";
import { appFrames, captureStack, formatFrame, formatFrames, type Frame } from "./stack";
import { safeStorage } from "./storage";
import { activeTrace, markReactConnected, record, recordCommit, touch, trackTimer, untrackTimer } from "./trace";

/** Timers longer than this are not awaited when closing the trace. */
const MAX_PENDING_TIMER = 5_000;
const CALLER_FRAMES = 4;
const LISTENER_FRAMES = 2;
const MAX_LISTENERS_PER_TARGET = 50;
const MAX_HANDLERS_SHOWN = 4;
const OWNER_CHAIN_DEPTH = 2;
const STORAGE_VALUE_LIMIT = 120;
const IDB_VALUE_LIMIT = 160;
const LABEL_LIMIT = 40;
const RELEVANT_KEYS = ["Enter", "Escape", "Tab", " "];
const ANONYMOUS = "(anonymous)";
const USER_EVENTS = ["click", "dblclick", "submit", "change", "keydown"] as const;
const REACT_PROPS: Record<string, string[]> = {
  click: ["onClick", "onClickCapture", "onMouseDown", "onPointerDown"],
  dblclick: ["onDoubleClick"],
  submit: ["onSubmit"],
  change: ["onChange", "onInput"],
  keydown: ["onKeyDown", "onKeyDownCapture"],
};

export function installTraceHooks(): void {
  patchTimers();
  patchStorage();
  patchIndexedDb();
  patchHistory();
  patchAddEventListener();
  listenUserEvents();
  connectReact();
}

/** App frames if a trace is active and the call comes from the app; otherwise null. */
function appCaller(): Frame[] | null {
  if (!activeTrace()) return null;
  const frames = appFrames(captureStack(), CALLER_FRAMES);
  return frames.length ? frames : null;
}

// ---------- Timers ----------

type TimerFn = (handler: unknown, delay?: number, ...args: unknown[]) => number;
type Callback = (...args: unknown[]) => unknown;

function describeTimer(handler: unknown, delay: unknown): { ms: number; name: string } {
  return { ms: Number(delay) || 0, name: (handler as Callback).name || ANONYMOUS };
}

function patchTimers(): void {
  const originalSetTimeout = window.setTimeout.bind(window) as unknown as TimerFn;
  const originalSetInterval = window.setInterval.bind(window) as unknown as TimerFn;

  const patchedSetTimeout: TimerFn = (handler, delay, ...args) => {
    const frames = typeof handler === "function" ? appCaller() : null;
    if (!frames) return originalSetTimeout(handler, delay, ...args);
    const fn = handler as Callback;
    const { ms, name } = describeTimer(handler, delay);
    record({ kind: "timer", text: `setTimeout ${ms}ms → ${name}`, frames });
    let id = 0;
    const wrapped = function (this: unknown, ...a: unknown[]) {
      untrackTimer(id);
      record({ kind: "timer", text: `setTimeout fired ${ms}ms → ${name}` });
      return fn.apply(this, a);
    };
    id = originalSetTimeout(wrapped, delay, ...args);
    if (ms <= MAX_PENDING_TIMER) trackTimer(id);
    return id;
  };

  const patchedClearTimeout = (id?: number) => {
    if (id !== undefined) untrackTimer(id);
    nativeClearTimeout(id);
  };

  const patchedSetInterval: TimerFn = (handler, delay, ...args) => {
    const frames = typeof handler === "function" ? appCaller() : null;
    if (frames) {
      const { ms, name } = describeTimer(handler, delay);
      record({ kind: "timer", text: `setInterval ${ms}ms → ${name}`, frames });
    }
    return originalSetInterval(handler, delay, ...args);
  };

  window.setTimeout = patchedSetTimeout as unknown as typeof window.setTimeout;
  window.clearTimeout = patchedClearTimeout as unknown as typeof window.clearTimeout;
  window.setInterval = patchedSetInterval as unknown as typeof window.setInterval;
}

// ---------- Web Storage ----------

function patchStorage(): void {
  if (typeof Storage === "undefined") return;
  const proto = Storage.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const areaOf = (s: Storage) => (safeStorage("localStorage") === s ? "localStorage" : "sessionStorage");
  for (const [method, describe] of Object.entries(STORAGE_CALLS)) {
    const original = proto[method]!;
    proto[method] = function (this: Storage, ...args: unknown[]) {
      const frames = appCaller();
      if (frames) record({ kind: "storage", text: `${areaOf(this)}.${method}(${describe(args)})`, frames });
      return original.apply(this, args);
    };
  }
}

/** Storage methods that modify data → how to display their arguments. */
const STORAGE_CALLS: Record<string, (args: unknown[]) => string> = {
  setItem: ([key, value]) => `"${String(key)}", ${clip(redactEntry(String(key), String(value)), STORAGE_VALUE_LIMIT)}`,
  removeItem: ([key]) => `"${String(key)}"`,
  clear: () => "",
};

// ---------- IndexedDB ----------

const IDB_METHODS = ["put", "add", "delete", "clear", "get", "getAll", "getAllKeys", "count", "openCursor"] as const;

function patchIndexedDb(): void {
  if (typeof IDBObjectStore === "undefined") return;
  const proto = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of IDB_METHODS) {
    const original = proto[method];
    if (typeof original !== "function") continue;
    proto[method] = function (this: IDBObjectStore, ...args: unknown[]) {
      const frames = appCaller();
      if (frames) record({ kind: "idb", text: describeIdb({ store: this, method, args }), frames });
      return original.apply(this, args);
    };
  }
}

interface DescribeIdbParams {
  store: IDBObjectStore;
  method: string;
  args: unknown[];
}

function describeIdb({ store, method, args }: DescribeIdbParams): string {
  const where = `${store.transaction.db.name}/${store.name}`;
  const show = (v: unknown) => safeJson(v, { maxDepth: 3, maxString: 100, maxOutput: IDB_VALUE_LIMIT });
  if (method === "put" || method === "add") {
    const [value, key] = args;
    const keyPath = typeof store.keyPath === "string" ? store.keyPath : null;
    const k = key ?? (keyPath && value && typeof value === "object" ? (value as Record<string, unknown>)[keyPath] : undefined);
    return `${method} ${where}${k !== undefined ? ` key=${show(k)}` : ""} ${show(value)}`;
  }
  return `${method} ${where}${args.length && args[0] !== undefined ? ` ${show(args[0])}` : ""}`;
}

// ---------- Navigation ----------

function patchHistory(): void {
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method];
    history[method] = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
      const frames = appCaller();
      if (frames) record({ kind: "nav", text: `history.${method}(${url ? String(url) : ""})`, frames });
      return original.call(this, data, unused, url);
    };
  }
  window.addEventListener("popstate", () => record({ kind: "nav", text: `popstate → ${location.pathname}${location.search}` }));
  window.addEventListener("hashchange", () => record({ kind: "nav", text: `hashchange → ${location.hash}` }));
}

// ---------- Native listeners ----------

type NativeListener = { type: string; name: string; frames: Frame[] };
const listeners = new WeakMap<EventTarget, NativeListener[]>();

/** Records who adds listeners (only those added from app code). */
function patchAddEventListener(): void {
  const original = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (listener && (USER_EVENTS as readonly string[]).includes(type)) trackNativeListener({ target: this, type, listener });
    return original.call(this, type, listener, options);
  };
}

interface TrackListenerParams {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
}

function trackNativeListener({ target, type, listener }: TrackListenerParams): void {
  const frames = appFrames(captureStack(), LISTENER_FRAMES);
  if (!frames.length) return;
  const list = listeners.get(target) ?? [];
  if (list.length >= MAX_LISTENERS_PER_TARGET) return;
  const fn = typeof listener === "function" ? listener : listener.handleEvent;
  list.push({ type, name: fn?.name || ANONYMOUS, frames });
  listeners.set(target, list);
}

function nativeListenersFor(target: Element, type: string): string[] {
  const out: string[] = [];
  const chain: EventTarget[] = [];
  for (let node: Element | null = target; node; node = node.parentElement) chain.push(node);
  chain.push(document, window);
  for (const t of chain) {
    for (const l of listeners.get(t) ?? []) {
      if (l.type !== type) continue;
      const where = t instanceof Element ? describeNode(t) : t === document ? "document" : "window";
      out.push(`native listener ${type}=${l.name} on ${where} (added at ${formatFrames(l.frames)})`);
    }
  }
  return out;
}

// ---------- User events ----------

function listenUserEvents(): void {
  for (const type of USER_EVENTS) {
    document.addEventListener(
      type,
      (event) => {
        if (!activeTrace()) return;
        const target = event.target;
        if (!(target instanceof Element) || target.closest(`[${ROOT_ATTR}]`)) return;
        if (event instanceof KeyboardEvent && !RELEVANT_KEYS.includes(event.key)) return;
        record({ kind: "event", text: describeEvent(event, target), details: eventDetails(target, type) });
      },
      true,
    );
  }
}

function describeEvent(event: Event, target: Element): string {
  const key = event instanceof KeyboardEvent ? ` ${event.key}` : "";
  const ref = target.getAttribute(REF_ATTR);
  const label = target.getAttribute("aria-label") ?? oneLine(target.textContent ?? "", LABEL_LIMIT);
  return `${event.type}${key} on ${describeNode(target)}${label ? ` "${label}"` : ""}${ref ? ` [${ref}]` : ""} · ${cssPath(target)}`;
}

/** Which code handles the event: React handlers (with JSX and component) and native listeners. */
async function eventDetails(target: Element, type: string): Promise<string[]> {
  const props = REACT_PROPS[type] ?? [];
  const handlers = handlersFor(target, props).slice(0, MAX_HANDLERS_SHOWN);
  const lines = await Promise.all(
    handlers.map(async (h) => {
      const jsx = await jsxLocation(h.fiber);
      const owner = componentChain(h.fiber, OWNER_CHAIN_DEPTH).join(" ← ");
      return `↳ ${h.prop}=${h.fn} on ${h.element}${owner ? ` · component ${owner}` : ""}${jsx ? ` · JSX ${formatFrame(jsx)}` : ""}`;
    }),
  );
  const natives = nativeListenersFor(target, type).slice(0, MAX_HANDLERS_SHOWN).map((l) => `↳ ${l}`);
  const submitter = target.closest("button, input[type=submit]") as HTMLButtonElement | null;
  if (type === "click" && submitter?.form && submitter.type === "submit") {
    lines.push(`↳ submit button: fires the submit event of its <form> (see the next event)`);
  }
  if (!lines.length && !natives.length) {
    const owner = nearestComponent(fiberOf(target));
    lines.push(`↳ no ${type} handler detected${owner ? ` (component ${componentChain(owner, OWNER_CHAIN_DEPTH).join(" ← ")})` : ""}`);
  }
  return [...lines, ...natives];
}

// ---------- React ----------

type DevtoolsHook = {
  renderers?: Map<number, unknown>;
  inject?: (renderer: unknown) => number;
  onCommitFiberRoot?: (id: number, root: { current: Fiber }, ...rest: unknown[]) => void;
  [key: string]: unknown;
};

/**
 * Hooks into __REACT_DEVTOOLS_GLOBAL_HOOK__. If it doesn't exist, creates a minimal one:
 * React only uses it if it existed when react-dom loaded (or was created by react-refresh /
 * the extension). The content script runs at document_start, so the hook is in place first.
 */
function connectReact(): void {
  const w = window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: DevtoolsHook };
  let hook = w.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook) {
    const renderers = new Map<number, unknown>();
    hook = {
      renderers,
      supportsFiber: true,
      isDisabled: false,
      inject(renderer: unknown) {
        const id = renderers.size + 1;
        renderers.set(id, renderer);
        return id;
      },
      onCommitFiberRoot() {},
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      checkDCE() {},
    };
    w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  }

  // There may be a prior hook (React DevTools extension, Vite react-refresh)
  // that React already injected into: the first commit confirms the connection.
  const original = hook.onCommitFiberRoot;
  hook.onCommitFiberRoot = function (this: DevtoolsHook, id, root, ...rest) {
    markReactConnected();
    if (activeTrace()) {
      try {
        recordCommit(renderedComponents(root.current));
      } catch {
        // A failed render walk must not break the page's commit; still count it as activity.
        touch();
      }
    }
    return original?.call(this, id, root, ...rest);
  };
}


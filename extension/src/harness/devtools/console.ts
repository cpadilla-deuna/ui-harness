// Console capture and unhandled errors (window.onerror, unhandledrejection).
// Always forwards to the original console.

import { RingBuffer, idGenerator } from "./buffer";
import { emit } from "./bus";
import { redactDeep, scrubString } from "./redact";
import { clampLimit, clip, limitOutput, toSafe } from "./serialize";
import { appFrames, captureStack, formatFrames, parseStack, resolveFrames, type Frame } from "./stack";
import { state } from "./state";

export type LogLevel = "log" | "info" | "warn" | "error" | "debug";

export type LogEntry = {
  id: string;
  level: LogLevel;
  source: "console" | "uncaught" | "unhandledrejection";
  /** performance.now() of the first occurrence. */
  time: number;
  /** Args already converted with toSafe (not redacted). */
  args: unknown[];
  /** JSON of `args`, used to group consecutive repeats without re-serializing. */
  key: string;
  frames: Frame[];
  count: number;
  traceId?: string;
};

export type LogFilter = { level?: string; search?: string; since?: string; limit?: number };

const MAX_ENTRIES = 1000;
const LEVELS: LogLevel[] = ["log", "info", "warn", "error", "debug"];
const MAX_ENTRY_FRAMES = 6;
const MAX_FORMATTED_FRAMES = 4;
const DEFAULT_LIMIT = 50;
const DEFAULT_TEXT_MAX = 600;
const SEARCH_TEXT_MAX = 5000;
const CAPTURE_OPTIONS = { maxDepth: 3, maxKeys: 30, maxString: 2000 };

interface RecordParams {
  level: LogLevel;
  source: LogEntry["source"];
  args: unknown[];
  frames: Frame[];
}

const entries = new RingBuffer<LogEntry>(MAX_ENTRIES);
const nextId = idGenerator("l");

export function installConsole(): void {
  for (const level of LEVELS) patchLevel(level);

  window.addEventListener("error", (event) => {
    // Resource loading errors (<img>, <script>) arrive without `error`.
    const target = event.target;
    if (target && target !== window && target instanceof Element) {
      const src = (target as HTMLImageElement).src || (target as HTMLLinkElement).href || "";
      record({
        level: "error",
        source: "uncaught",
        args: [`Error loading resource <${target.tagName.toLowerCase()}> ${src}`],
        frames: [],
      });
      return;
    }
    const err = event.error;
    const frames = err instanceof Error && err.stack ? parseStack(err.stack) : [];
    const where = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
    record({ level: "error", source: "uncaught", args: [err instanceof Error ? err : `${event.message}${where}`], frames });
  }, true);

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const frames = reason instanceof Error && reason.stack ? parseStack(reason.stack) : [];
    record({ level: "error", source: "unhandledrejection", args: ["Promise rejected without catch:", reason], frames });
  });
}

function patchLevel(level: LogLevel): void {
  const original = console[level];
  if (typeof original !== "function") return;
  console[level] = function (...args: unknown[]) {
    try {
      if (state.suppress === 0) {
        const err = args.find((a): a is Error => a instanceof Error);
        record({ level, source: "console", args, frames: err?.stack ? parseStack(err.stack) : callerFrames(level) });
      }
    } catch {
      // Never break the app's console.*.
    }
    return original.apply(this, args);
  };
}

function record({ level, source, args: rawArgs, frames }: RecordParams): void {
  const args = rawArgs.map((a) => toSafe(a, CAPTURE_OPTIONS));
  const key = JSON.stringify(args);
  const last = entries.last();
  if (last && last.level === level && last.source === source && last.key === key) {
    last.count++;
    return;
  }
  const entry: LogEntry = {
    id: nextId(),
    level,
    source,
    time: performance.now(),
    args,
    key,
    frames: appFrames(frames, MAX_ENTRY_FRAMES),
    count: 1,
    traceId: state.activeTrace?.id,
  };
  entries.push(entry);
  emit("log", entry);
}

/**
 * The stack is only shown for warn/error or inside a trace: capturing it on
 * every console.log would be wasted work on the hottest path.
 */
function callerFrames(level: LogLevel): Frame[] {
  return level === "warn" || level === "error" || state.activeTrace ? captureStack() : [];
}

// ---------- Queries ----------

export function isErrorLog(e: LogEntry): boolean {
  return e.level === "error";
}

export function lastLogSeq(): number {
  return nextId.current();
}

export function logsSince(seq: number): LogEntry[] {
  return entries.values().filter((e) => nextId.seq(e.id) > seq);
}

/** Log text, already redacted. */
export function logText(e: LogEntry, max = DEFAULT_TEXT_MAX): string {
  const text = e.args
    .map((a) => {
      const safe = redactDeep(a);
      if (typeof safe === "string") return safe;
      if (isErrorLike(safe)) return `${safe.name}: ${safe.message}`;
      return JSON.stringify(safe);
    })
    .join(" ");
  return clip(scrubString(text), max);
}

function isErrorLike(v: unknown): v is { name: string; message: string } {
  return typeof v === "object" && v !== null && "name" in v && "message" in v;
}

export async function listLogs(filter: LogFilter = {}): Promise<string> {
  const levels = filter.level?.split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);
  const search = filter.search?.toLowerCase();
  const sinceSeq = filter.since ? nextId.seq(filter.since) : 0;
  const matches = entries.values().filter(
    (e) =>
      nextId.seq(e.id) > sinceSeq &&
      (!levels?.length || levels.includes(e.level)) &&
      (!search || logText(e, SEARCH_TEXT_MAX).toLowerCase().includes(search)),
  );
  const limit = clampLimit(filter.limit, DEFAULT_LIMIT);
  const shown = matches.slice(-limit);
  const lines = await Promise.all(shown.map(formatLog));
  const header = `${matches.length} log(s)${matches.length > shown.length ? `, showing the last ${shown.length}` : ""}.`;
  return limitOutput([header, ...lines].join("\n") || "(no logs)");
}

export async function formatLog(e: LogEntry): Promise<string> {
  const count = e.count > 1 ? ` ×${e.count}` : "";
  const source = e.source === "console" ? "" : ` [${e.source}]`;
  const head = `${e.id} ${e.level}${count}${source} +${(e.time / 1000).toFixed(1)}s ${logText(e)}`;
  if (!e.frames.length || (e.level !== "error" && e.level !== "warn")) return head;
  const frames = await resolveFrames(e.frames.slice(0, MAX_FORMATTED_FRAMES));
  return `${head}\n    at ${formatFrames(frames)}`;
}

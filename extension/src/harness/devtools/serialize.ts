// Converts any JS value into something JSON-safe and bounded (cycles, depth,
// DOM, Error, Map/Set…) to show to Claude. Also formatting helpers
// shared by the devtools tools.

import { errorMessage } from "../../shared/errors";
import { redactDeep } from "./redact";

type Options = { maxDepth?: number; maxKeys?: number; maxString?: number };

const DEFAULTS: Required<Options> = { maxDepth: 4, maxKeys: 50, maxString: 1000 };

const MAX_ERROR_STACK = 1500;
const MAX_NODE_TEXT = 40;
const MAX_CLASS_NAMES = 3;
const MAX_LIMIT = 200;
const MAX_SELECTOR_DEPTH = 5;
const MAX_SELECTOR_CLASSES = 2;
const BYTES_PER_KB = 1024;

/** State shared while walking one value. */
interface WalkContext {
  depth: number;
  opts: Required<Options>;
  seen: WeakSet<object>;
}

interface ListParams {
  items: Iterable<unknown>;
  size: number;
  ctx: WalkContext;
}

interface EntriesParams {
  entries: Iterable<[unknown, unknown]>;
  size: number;
  type: string;
  ctx: WalkContext;
}

function descend(ctx: WalkContext): WalkContext {
  return { ...ctx, depth: ctx.depth + 1 };
}

/** Character cap per tool result. */
export const MAX_OUTPUT = 8_000;

export function toSafe(value: unknown, options: Options = {}): unknown {
  const opts = { ...DEFAULTS, ...options };
  return convert(value, { depth: 0, opts, seen: new WeakSet() });
}

interface PrimitiveTypes {
  string: string;
  number: number;
  boolean: boolean;
  undefined: undefined;
  bigint: bigint;
  symbol: symbol;
  function: { name: string };
}

const PRIMITIVE_CONVERTERS: { [T in keyof PrimitiveTypes]: (value: PrimitiveTypes[T], opts: Required<Options>) => unknown } = {
  string: (value, opts) => clip(value, opts.maxString),
  number: (value) => (Number.isFinite(value) ? value : String(value)),
  boolean: (value) => value,
  undefined: () => "[undefined]",
  bigint: (value) => `${value}n`,
  symbol: (value) => value.toString(),
  function: (value) => `[Function ${value.name || "anonymous"}]`,
};

type PrimitiveConverter = (value: unknown, opts: Required<Options>) => unknown;

function convert(value: unknown, ctx: WalkContext): unknown {
  const { depth, opts, seen } = ctx;
  const convertPrimitive = (PRIMITIVE_CONVERTERS as Record<string, PrimitiveConverter | undefined>)[typeof value];
  if (convertPrimitive) return convertPrimitive(value, opts);
  if (value === null) return null;

  const obj = value as object;
  const leaf = describeLeaf(obj);
  if (leaf !== undefined) return leaf;
  if (seen.has(obj)) return "[Circular]";
  if (depth >= opts.maxDepth) return Array.isArray(obj) ? `[Array(${obj.length})]` : `[${typeName(obj)}]`;
  seen.add(obj);

  try {
    if (obj instanceof Error) return convertError(obj, ctx);
    if (obj instanceof Map) return convertEntries({ entries: obj, size: obj.size, type: "Map", ctx });
    if (obj instanceof Set) return convertList({ items: obj, size: obj.size, ctx });
    if (Array.isArray(obj)) return convertList({ items: obj, size: obj.length, ctx });
    if (ArrayBuffer.isView(obj)) return `[${typeName(obj)}(${(obj as ArrayBufferView).byteLength} bytes)]`;
    return convertEntries({ entries: ownEntries(obj), size: Object.keys(obj).length, type: typeName(obj), ctx });
  } catch (err) {
    return `[Not serializable: ${errorMessage(err)}]`;
  } finally {
    seen.delete(obj);
  }
}

/** Values represented directly as a string, without walking them. */
function describeLeaf(obj: object): string | undefined {
  if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? "Invalid Date" : obj.toISOString();
  if (obj instanceof RegExp) return obj.toString();
  if (typeof Window !== "undefined" && obj instanceof Window) return "[Window]";
  if (typeof Node !== "undefined" && obj instanceof Node) return describeNode(obj);
  if (typeof Promise !== "undefined" && obj instanceof Promise) return "[Promise]";
  if (obj instanceof ArrayBuffer) return `[ArrayBuffer(${obj.byteLength} bytes)]`;
  if (typeof Blob !== "undefined" && obj instanceof Blob) return `[Blob ${obj.type || "?"} ${obj.size} bytes]`;
  if (isReactElement(obj)) return `[ReactElement ${reactElementName(obj)}]`;
  return undefined;
}

function convertError(err: Error, ctx: WalkContext) {
  const out: Record<string, unknown> = { name: err.name, message: err.message };
  if (err.stack) out.stack = clip(err.stack, MAX_ERROR_STACK);
  if ("cause" in err && err.cause !== undefined) out.cause = convert(err.cause, descend(ctx));
  return out;
}

// Collections are walked only up to `maxKeys`: they are not copied whole.

function convertList({ items, size, ctx }: ListParams) {
  const { maxKeys } = ctx.opts;
  const out: unknown[] = [];
  for (const v of items) {
    if (out.length >= maxKeys) break;
    out.push(convert(v, descend(ctx)));
  }
  if (size > maxKeys) out.push(`… ${size - maxKeys} more`);
  return out;
}

function convertEntries({ entries, size, type, ctx }: EntriesParams) {
  const { maxKeys } = ctx.opts;
  const out: Record<string, unknown> = {};
  if (type !== "Object" && type !== "") out["[[type]]"] = type;
  let count = 0;
  for (const [k, v] of entries) {
    if (count++ >= maxKeys) break;
    out[String(k)] = convert(v, descend(ctx));
  }
  if (size > maxKeys) out["…"] = `${size - maxKeys} more keys`;
  return out;
}

function* ownEntries(obj: object): Generator<[string, unknown]> {
  for (const key of Object.keys(obj)) yield [key, (obj as Record<string, unknown>)[key]];
}

export function describeNode(node: Node): string {
  if (node instanceof Element) {
    const id = node.id ? `#${node.id}` : "";
    const cls = typeof node.className === "string" && node.className.trim()
      ? `.${node.className.trim().split(/\s+/).slice(0, MAX_CLASS_NAMES).join(".")}`
      : "";
    return `<${node.tagName.toLowerCase()}${id}${cls}>`;
  }
  if (node.nodeType === Node.TEXT_NODE) return `#text "${clip(node.textContent ?? "", MAX_NODE_TEXT)}"`;
  return `[${node.nodeName}]`;
}

function typeName(obj: object): string {
  const proto = Object.getPrototypeOf(obj);
  if (proto === null) return "Object";
  return proto.constructor?.name ?? "Object";
}

function isReactElement(obj: object): boolean {
  const tag = (obj as { $$typeof?: symbol }).$$typeof;
  return typeof tag === "symbol" && tag.description?.startsWith("react.") === true && "props" in obj;
}

function reactElementName(obj: object): string {
  const type = (obj as { type?: unknown }).type;
  if (typeof type === "string") return `<${type}>`;
  if (typeof type === "function") return `<${type.name || "Anonymous"}>`;
  return "<?>";
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (+${text.length - max} chars)` : text;
}

/** Compact JSON of a value already converted with `toSafe`. */
export function stringify(value: unknown, max = MAX_OUTPUT): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 1) ?? String(value);
  return clip(text, max);
}

/** Trims a multi-line output to MAX_OUTPUT, noting how much was cut. */
export function limitOutput(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max);
  const head = text.slice(0, cut > max / 2 ? cut : max);
  return `${head}\n… (output truncated: ${text.length - head.length} more chars; use filters or limit)`;
}

/** Text on one line (whitespace collapsed) and trimmed. */
export function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/g, " ").trim(), max);
}

export interface SafeJsonOptions extends Options {
  maxOutput?: number;
}

/** Compact, bounded and redacted JSON of any value. */
export function safeJson(value: unknown, options: SafeJsonOptions = {}): string {
  const { maxOutput = MAX_OUTPUT, ...convertOptions } = options;
  return clip(JSON.stringify(redactDeep(toSafe(value, convertOptions))) ?? "undefined", maxOutput);
}

/** Normalizes a query's `limit` to [1, MAX_LIMIT]. */
export function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit ?? fallback)));
}

export function formatBytes(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes}B`;
  if (bytes < BYTES_PER_KB ** 2) return `${(bytes / BYTES_PER_KB).toFixed(1)}KB`;
  return `${(bytes / BYTES_PER_KB ** 2).toFixed(2)}MB`;
}

/** Readable and reasonably unique CSS selector. */
export function cssPath(el: Element): string {
  const parts: string[] = [];
  for (let node: Element | null = el; node && node !== document.body && parts.length < MAX_SELECTOR_DEPTH; node = node.parentElement) {
    if (node.id) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      break;
    }
    let part = node.tagName.toLowerCase();
    const cls = [...node.classList].filter((c) => !c.startsWith("uih-")).slice(0, MAX_SELECTOR_CLASSES);
    if (cls.length) part += `.${cls.map((c) => CSS.escape(c)).join(".")}`;
    const parent = node.parentElement;
    if (parent) {
      const same = [...parent.children].filter((c) => c.tagName === node!.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
    }
    parts.unshift(part);
  }
  return parts.join(" > ");
}

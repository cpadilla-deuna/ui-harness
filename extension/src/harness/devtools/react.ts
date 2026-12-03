// Reads React internals (fibers) from the DOM: owning component,
// props, hooks/state, handlers and JSX location. Best-effort: depends on
// internal details of React 16–19 in development mode.

import { describeNode, safeJson, toSafe } from "./serialize";
import { appFrames, parseStack, resolveFrames, type Frame } from "./stack";

export type Fiber = {
  tag: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type: any;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
  memoizedProps: Record<string, unknown> | null;
  memoizedState: unknown;
  stateNode: unknown;
  alternate: Fiber | null;
  flags?: number;
  _debugStack?: unknown;
  _debugSource?: { fileName: string; lineNumber: number; columnNumber?: number };
};

const FUNCTION = 0;
const CLASS = 1;
const FORWARD_REF = 11;
const MEMO = 14;
const SIMPLE_MEMO = 15;
const COMPONENT_TAGS = new Set([FUNCTION, CLASS, FORWARD_REF, MEMO, SIMPLE_MEMO]);

export function fiberOf(el: Element): Fiber | null {
  for (const key of Object.keys(el)) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"))
      return (el as unknown as Record<string, Fiber>)[key] ?? null;
  }
  return null;
}

export function isComponent(fiber: Fiber): boolean {
  return COMPONENT_TAGS.has(fiber.tag);
}

export function componentName(fiber: Fiber): string {
  const type = fiber.type;
  if (!type) return "?";
  if (typeof type === "string") return type;
  if (type.displayName) return type.displayName;
  if (fiber.tag === FORWARD_REF) return type.render?.displayName || type.render?.name || "ForwardRef";
  if (fiber.tag === MEMO) return `Memo(${type.type?.displayName || type.type?.name || "?"})`;
  return type.name || "Anonymous";
}

export function nearestComponent(fiber: Fiber | null): Fiber | null {
  for (let f = fiber; f; f = f.return) if (isComponent(f)) return f;
  return null;
}

/** Components from the nearest to the root: "TodoRow ← App". */
export function componentChain(fiber: Fiber | null, max = 6): string[] {
  const names: string[] = [];
  for (let f = fiber; f && names.length < max; f = f.return) if (isComponent(f)) names.push(componentName(f));
  return names;
}

/** Where this fiber's JSX was written (file:line), if React exposes it. */
export async function jsxLocation(fiber: Fiber): Promise<Frame | null> {
  if (fiber._debugSource) {
    const { fileName, lineNumber, columnNumber = 0 } = fiber._debugSource;
    return { fn: "", url: fileName, line: lineNumber, col: columnNumber };
  }
  const stack = fiber._debugStack;
  const text = stack instanceof Error ? stack.stack : typeof stack === "string" ? stack : undefined;
  if (!text) return null;
  const [frame] = appFrames(parseStack(text), 1);
  if (!frame) return null;
  const [resolved] = await resolveFrames([frame]);
  return resolved ?? frame;
}

export function propsOf(fiber: Fiber): unknown {
  const props = { ...(fiber.memoizedProps ?? {}) };
  if ("children" in props) props.children = summarizeChildren(props.children);
  return toSafe(props, { maxDepth: 3, maxKeys: 30, maxString: 300 });
}

function summarizeChildren(children: unknown): unknown {
  if (typeof children === "string" || typeof children === "number") return children;
  if (Array.isArray(children)) return `[${children.length} children]`;
  return children == null ? children : "[ReactNode]";
}

type HookNode = { memoizedState: unknown; queue: { dispatch?: unknown } | null; next: HookNode | null };

/** Hooks of a function component, in declaration order. */
export function hooksOf(fiber: Fiber, max = 25): string[] {
  if (fiber.tag === CLASS) {
    const instance = fiber.stateNode as { state?: unknown } | null;
    return [`this.state = ${safeJson(instance?.state, { maxDepth: 3 })}`];
  }
  const out: string[] = [];
  let hook = fiber.memoizedState as HookNode | null;
  for (let i = 0; hook && typeof hook === "object" && i < max; i++, hook = hook.next) {
    out.push(`[${i}] ${describeHook(hook)}`);
  }
  return out;
}

function describeHook(hook: HookNode): string {
  const value = hook.memoizedState;
  const show = (v: unknown) => safeJson(v, { maxDepth: 3, maxKeys: 20, maxString: 200 });
  if (hook.queue && typeof hook.queue.dispatch === "function") return `state: ${show(value)}`;
  if (isEffect(value)) return `effect (deps: ${show(value.deps)})`;
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && "current" in value)
    return `ref: ${show((value as { current: unknown }).current)}`;
  if (Array.isArray(value) && value.length === 2 && (Array.isArray(value[1]) || value[1] === null))
    return `memo/callback: ${show(value[0])}`;
  return `other: ${show(value)}`;
}

function isEffect(value: unknown): value is { deps: unknown } {
  return Boolean(value && typeof value === "object" && "create" in value && "deps" in value);
}

export type Handler = { prop: string; fn: string; element: string; fiber: Fiber };

/**
 * React handlers (onClick, onSubmit…) that would run for an event on `el`:
 * React delegates, so the element and its ancestors are walked.
 */
export function handlersFor(el: Element, props: string[]): Handler[] {
  const found: Handler[] = [];
  for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
    const fiber = fiberOf(node);
    const memo = fiber?.memoizedProps;
    if (!fiber || !memo) continue;
    for (const prop of props) {
      const fn = memo[prop];
      if (typeof fn === "function")
        found.push({ prop, fn: fn.name || "(anonymous)", element: describeNode(node), fiber });
    }
  }
  return found;
}

const PERFORMED_WORK = 1;

/**
 * Components rendered in the last commit (like React DevTools):
 * a subtree whose `child` is the same object as in the previous commit bailed
 * out and is not walked; within what is walked, the PerformedWork flag decides.
 */
export function renderedComponents(hostRoot: Fiber, limit = 20_000): string[] {
  const names: string[] = [];
  const stack: Fiber[] = [hostRoot];
  let visited = 0;
  while (stack.length && visited++ < limit) {
    const fiber = stack.pop()!;
    const prev = fiber.alternate;
    if (isComponent(fiber) && (!prev || ((fiber.flags ?? 0) & PERFORMED_WORK)))
      names.push(componentName(fiber));
    if (prev && fiber.child === prev.child) continue;
    for (let child = fiber.child; child; child = child.sibling) stack.push(child);
  }
  return names;
}

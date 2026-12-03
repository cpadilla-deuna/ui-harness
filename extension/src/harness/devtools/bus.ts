// Internal event bus: the capturers (network, console, storage…) publish
// and the consumers (trace, UI counters) subscribe.

import type { LogEntry } from "./console";
import type { NetworkEntry } from "./network";

export type DevEvents = {
  requestStart: NetworkEntry;
  requestEnd: NetworkEntry;
  log: LogEntry;
};

type Listener<E extends keyof DevEvents> = (payload: DevEvents[E]) => void;

const listeners: { [E in keyof DevEvents]?: Set<Listener<E>> } = {};

export function on<E extends keyof DevEvents>(event: E, fn: Listener<E>): () => void {
  const all = listeners as Record<string, Set<Listener<E>> | undefined>;
  const set = (all[event] ??= new Set());
  set.add(fn);
  return () => set.delete(fn);
}

export function emit<E extends keyof DevEvents>(event: E, payload: DevEvents[E]): void {
  const set = listeners[event] as Set<Listener<E>> | undefined;
  if (!set) return;
  for (const fn of set) {
    try {
      fn(payload);
    } catch {
      // A broken consumer must not affect the instrumented app.
    }
  }
}

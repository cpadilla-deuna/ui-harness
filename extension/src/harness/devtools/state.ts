// Shared devtools state: configuration and the active trace. Kept separate to
// avoid cycles between network/console/storage and trace.

import type { DevtoolsConfig } from "../../shared/types";
import { configureRedaction } from "./redact";

/** What the capturers need from the active trace (the full `Trace` lives in trace.ts). */
export type ActiveTrace = {
  id: string;
  /** W3C trace-id (32 hex) for `traceparent`. */
  w3cTraceId: string;
};

export const state: { propagateTrace: boolean; activeTrace: ActiveTrace | null; suppress: number } = {
  propagateTrace: false,
  /** Single source of truth for the active trace. */
  activeTrace: null,
  /** >0 while the harness does its own work that must not be recorded. */
  suppress: 0,
};

export function configure(config: DevtoolsConfig): void {
  state.propagateTrace = config.propagateTrace ?? false;
  configureRedaction(config.redact);
}

/** Runs `fn` without recording the traffic it generates (e.g. screenshot). */
export async function withoutCapture<T>(fn: () => Promise<T>): Promise<T> {
  state.suppress++;
  try {
    return await fn();
  } finally {
    state.suppress--;
  }
}

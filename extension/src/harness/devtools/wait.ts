// wait_for: waits for a text or element to appear/disappear, or for the
// network to go idle. Ignores the harness's own text.

import { REF_ATTR, ROOT_ATTR } from "../browser/snapshot";
import { MAX_WAIT_MS } from "../../shared/types";
import { nativeSetTimeout } from "./native";
import { pendingRequests } from "./network";

export type WaitQuery = { text?: string; ref?: string; gone?: boolean; networkIdle?: boolean; timeoutMs?: number };

const POLL_MS = 100;
const IDLE_MS = 500;
const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 100;
const MAX_PENDING_SHOWN = 5;

export async function waitFor(q: WaitQuery): Promise<string> {
  if (!q.text && !q.ref && !q.networkIdle) throw new Error("Specify text, ref or networkIdle.");
  const timeout = Math.min(Math.max(q.timeoutMs ?? DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS), MAX_WAIT_MS);
  const started = performance.now();
  let idleSince: number | null = null;

  while (performance.now() - started < timeout) {
    const now = performance.now();
    if (q.networkIdle) idleSince = pendingRequests().length ? null : (idleSince ?? now);
    const networkOk = !q.networkIdle || (idleSince !== null && now - idleSince >= IDLE_MS);
    if (networkOk && conditionMet(q)) return `Done in ${Math.round(now - started)}ms (${describe(q)}).`;
    await sleep(POLL_MS);
  }
  const pending = pendingRequests().map((r) => `${r.id} ${r.method} ${r.url}`);
  throw new Error(
    `Timeout ${timeout}ms waiting for ${describe(q)}.${pending.length ? ` Pending requests: ${pending.slice(0, MAX_PENDING_SHOWN).join(", ")}` : ""}`,
  );
}

function conditionMet(q: WaitQuery): boolean {
  const presence: boolean[] = [];
  if (q.ref) presence.push(isRefPresent(q.ref));
  if (q.text) presence.push(pageText().includes(q.text.toLowerCase()));
  if (!presence.length) return true;
  return presence.every((isPresent) => (q.gone ? !isPresent : isPresent));
}

function isRefPresent(ref: string): boolean {
  return Boolean(document.querySelector(`[${REF_ATTR}="${CSS.escape(ref)}"]`)?.isConnected);
}

function describe(q: WaitQuery): string {
  const parts = [];
  if (q.text) parts.push(`text "${q.text}"${q.gone ? " to disappear" : ""}`);
  if (q.ref) parts.push(`${q.ref}${q.gone ? " to disappear" : ""}`);
  if (q.networkIdle) parts.push("network idle");
  return parts.join(" + ");
}

/** Visible page text without the harness panel. */
function pageText(): string {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(`[${ROOT_ATTR}], script, style, noscript`)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  let text = "";
  while (walker.nextNode()) text += ` ${walker.currentNode.textContent ?? ""}`;
  return text.replace(/\s+/g, " ").toLowerCase();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => nativeSetTimeout(resolve, ms));
}

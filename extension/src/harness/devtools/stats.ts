// Error summaries for the UI (badge, "Fix errors") and for the delta
// appended after each Claude action.

import { on } from "./bus";
import { formatLog, isErrorLog, lastLogSeq, logText, logsSince, type LogEntry } from "./console";
import { formatFailed, formatLine, isFailed, lastRequestSeq, requestsSince, type NetworkEntry } from "./network";

export type DebugMark = { log: number; req: number; errors: number };

/** Cumulative error total (error logs + failed requests): the badge is a subtraction. */
let errorTotal = 0;
on("log", (e) => {
  if (isErrorLog(e)) errorTotal++;
});
on("requestEnd", (r) => {
  if (isFailed(r)) errorTotal++;
});

export function debugMark(): DebugMark {
  return { log: lastLogSeq(), req: lastRequestSeq(), errors: errorTotal };
}

export function errorCount(mark: DebugMark): number {
  return errorTotal - mark.errors;
}

/** Subscribes to changes that may alter the error count. */
export function onDebugChange(fn: () => void): () => void {
  const offLog = on("log", fn);
  const offReq = on("requestEnd", fn);
  return () => {
    offLog();
    offReq();
  };
}

function recentErrors(mark: DebugMark): { logs: LogEntry[]; failed: NetworkEntry[] } {
  return {
    logs: logsSince(mark.log).filter(isErrorLog),
    failed: requestsSince(mark.req).filter((r) => r.done && isFailed(r)),
  };
}

/** Errors and requests new since `mark`, to append to an action's result. */
export async function debugDelta(mark: DebugMark): Promise<string> {
  const errors = logsSince(mark.log).filter((l) => l.level === "error" || l.level === "warn");
  const requests = requestsSince(mark.req);
  if (!errors.length && !requests.length) return "";
  const lines: string[] = [];
  if (requests.length) {
    lines.push(`Network during the action (${requests.length}):`);
    lines.push(...requests.slice(-8).map((r) => `  ${isFailed(r) ? "⚠ " : ""}${formatLine(r, [])}`));
  }
  if (errors.length) {
    lines.push(`⚠ Console during the action (${errors.length}):`);
    lines.push(...(await Promise.all(errors.slice(-5).map(formatLog))).map((l) => `  ${l}`));
  }
  return lines.join("\n");
}

/** Message for "Fix errors": short, redacted summary. */
export function errorsPrompt(mark: DebugMark): string {
  const { logs, failed } = recentErrors(mark);
  const lines = [
    "There are errors in the page. Investigate the root cause with console_logs, network_requests/network_request and the repo code, and propose (or apply) the fix:",
    ...logs.slice(-5).map((e) => `- ${e.id} ${logText(e, 200)}`),
    ...failed.slice(-5).map((r) => `- ${formatFailed(r)}`),
  ];
  return lines.join("\n");
}

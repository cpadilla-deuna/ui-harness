import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getSessionInfo, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import type { ChatItem, HistoryEntry, ToolInput } from "../extension/src/shared/types";

// Claude Code already stores every transcript, but mixed with the CLI's own sessions.
// This index records which ones the Chrome extension created (one JSON per line, so
// several server instances can append without clobbering each other).
const INDEX = process.env.UIH_HISTORY_FILE ?? join(homedir(), ".claude-ai-interface", "sessions.jsonl");
const MAX_ENTRIES = 50;

type Indexed = { sessionId: string; cwd: string };

/** Records an extension session so it can be listed and resumed later. */
export function recordSession(sessionId: string, cwd: string): void {
  try {
    mkdirSync(dirname(INDEX), { recursive: true });
    appendFileSync(INDEX, JSON.stringify({ sessionId, cwd: resolve(cwd) }) + "\n");
  } catch {
    // History is a convenience: never break a live session for it.
  }
}

async function readIndex(): Promise<Indexed[]> {
  const file = Bun.file(INDEX);
  if (!(await file.exists())) return [];
  const seen = new Map<string, Indexed>();
  for (const line of (await file.text()).split("\n")) {
    try {
      const { sessionId, cwd } = JSON.parse(line) as Indexed;
      if (typeof sessionId === "string" && typeof cwd === "string") seen.set(sessionId, { sessionId, cwd });
    } catch {
      // Partial or corrupt line: skip.
    }
  }
  return [...seen.values()];
}

/** Extension sessions whose transcript still exists, newest first. */
export async function listHistory(): Promise<HistoryEntry[]> {
  const entries = await Promise.all(
    (await readIndex()).map(async ({ sessionId, cwd }): Promise<HistoryEntry | null> => {
      const info = await getSessionInfo(sessionId, { dir: cwd }).catch(() => undefined);
      if (!info) return null;
      const title = info.customTitle ?? info.summary ?? info.firstPrompt ?? sessionId;
      return { sessionId, cwd, title, lastModified: info.lastModified };
    }),
  );
  return entries
    .filter((e): e is HistoryEntry => e !== null)
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, MAX_ENTRIES);
}

/** The cwd of an indexed session, or undefined: only sessions the extension made can be read. */
export async function historyCwd(sessionId: string): Promise<string | undefined> {
  return (await readIndex()).find((e) => e.sessionId === sessionId)?.cwd;
}

/** Transcript as chat items (text and tool calls; images and tool results are dropped). */
export async function historyItems(sessionId: string, cwd: string): Promise<ChatItem[]> {
  const items: ChatItem[] = [];
  for (const m of await getSessionMessages(sessionId, { dir: cwd })) {
    if (m.type !== "user" && m.type !== "assistant") continue;
    const content = (m.message as { content?: unknown } | null)?.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks as Array<Record<string, unknown>>) {
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        items.push({ kind: m.type, text: b.text });
      } else if (b.type === "tool_use" && m.type === "assistant") {
        items.push({ kind: "tool", name: String(b.name), input: (b.input ?? {}) as ToolInput });
      }
    }
  }
  return items;
}

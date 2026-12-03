// Extension settings (chrome.storage.local).

import { BASE_PORT } from "./types";

export type Settings = {
  /** Session server (bun run index.tsx); discovered on ports 11000+. */
  serverUrl: string;
  /** Claude's cwd: the app repo. Empty = the server's. */
  cwd: string;
  /** Model id or alias (`sonnet`, `claude-opus-5-5`). Empty = the CLI's default. */
  model: string;
  /** Extra keys to redact in network/storage/console, comma-separated. */
  redactKeys: string;
  /** Extra origins to inject the harness into (optional permissions). */
  origins: string[];
};

const KEY = "settings";

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: `http://127.0.0.1:${BASE_PORT}`,
  cwd: "",
  model: "",
  redactKeys: "",
  origins: [],
};

export async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[KEY] as Partial<Settings> | undefined) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await loadSettings()), ...patch };
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

/** List of keys to redact, parsed from the text field. */
export function redactKeyList(value: string): string[] {
  return value
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

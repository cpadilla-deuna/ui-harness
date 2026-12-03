// Discovery of running servers: each instance serves one repo and takes a port
// from 11000 upwards, so the client probes that range with `GET /about` and
// shows the dev which directory each one is working on.

import { nativeFetch } from "../harness/devtools/native";
import { BASE_PORT, PORT_SPAN, SERVICE_ID, type AboutInfo } from "./types";

const DEFAULT_PROBE_TIMEOUT_MS = 600;

export type DiscoverOptions = {
  host?: string;
  basePort?: number;
  span?: number;
  /** Per-port timeout: a closed port fails at once, an open one must answer. */
  timeoutMs?: number;
  /** Extra base URLs to probe (e.g. the configured one, outside the range). */
  extraUrls?: string[];
};

/** Normalizes a base URL: no trailing slash, no path. */
export const baseUrl = (url: string): string => url.trim().replace(/\/+$/, "");

/**
 * Asks `GET <url>/about`. Returns null if nothing answers, if it is not this
 * server (another dev server on the same port) or if it times out.
 */
export async function probeServer(url: string, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<AboutInfo | null> {
  const base = baseUrl(url);
  if (!base) return null;
  try {
    const res = await nativeFetch(`${base}/about`, {
      signal: AbortSignal.timeout(timeoutMs),
      // The answer changes (sessions, branch): never serve it from cache.
      cache: "no-store",
    });
    if (!res.ok) return null;
    const info = (await res.json()) as AboutInfo;
    if (info?.service !== SERVICE_ID) return null;
    // `url` is how this client reaches it, which may differ from the server's own.
    return { ...info, url: base };
  } catch {
    return null;
  }
}

/** Probes the whole port range in parallel; returns the servers that answered. */
export async function discoverServers(options: DiscoverOptions = {}): Promise<AboutInfo[]> {
  const {
    host = "127.0.0.1",
    basePort = BASE_PORT,
    span = PORT_SPAN,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    extraUrls = [],
  } = options;

  const urls = new Set<string>();
  for (let port = basePort; port < basePort + span; port++) urls.add(`http://${host}:${port}`);
  for (const url of extraUrls) if (url.trim()) urls.add(baseUrl(url));

  const found = await Promise.all([...urls].map((url) => probeServer(url, timeoutMs)));
  // The same server may answer on two URLs (127.0.0.1 and localhost): one row.
  const byPid = new Map<number, AboutInfo>();
  for (const info of found) if (info && !byPid.has(info.pid)) byPid.set(info.pid, info);
  return [...byPid.values()].sort((a, b) => a.port - b.port);
}

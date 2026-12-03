import type {
  ActionSpec,
  BrowserImage,
  ChatItem,
  HistoryEntry,
  BrowserResult,
  ModelOption,
  ServerEventHandlers,
  ServerEventName,
  SessionClient,
} from "./types";
import { nativeFetch } from "../harness/devtools/native";

const READY: ServerEventName = "ready";

export type HarnessClient = ReturnType<typeof createClient>;

export type NewSession = {
  cwd?: string;
  actions?: ActionSpec[];
  client?: SessionClient;
  /** Model id or alias; undefined uses the CLI's default. */
  model?: string;
  /** Claude Code session id to continue; `cwd` must be the one it was created with. */
  resume?: string;
};

export interface BrowserResultParams {
  id: string;
  callId: string;
  result: BrowserResult;
}

interface RequestOptions {
  method: "GET" | "POST";
  body?: unknown;
}

/** HTTP + SSE client for the Claude sessions server. */
export function createClient(baseUrl: string) {
  const sessionUrl = (id: string) => `${baseUrl}/sessions/${id}`;

  return {
    createSession: ({ cwd, actions = [], client, model, resume }: NewSession = {}) =>
      request<{ id: string }>(`${baseUrl}/sessions`, {
        method: "POST",
        body: { cwd, actions, client, model, resume },
      }),

    /** Past extension sessions, newest first. */
    listHistory: () => request<HistoryEntry[]>(`${baseUrl}/history`, { method: "GET" }),

    historyItems: (sessionId: string) =>
      request<ChatItem[]>(`${baseUrl}/history/${sessionId}`, { method: "GET" }),

    /** Models this server can run (it may start a `claude` process to find out). */
    listModels: () => request<ModelOption[]>(`${baseUrl}/models`, { method: "GET" }),

    /** Changes the model of a live session; undefined restores the default. */
    setModel: (id: string, model?: string) =>
      request<{ model: string | null }>(`${sessionUrl(id)}/model`, {
        method: "POST",
        body: { model: model ?? "" },
      }),

    sendMessage: (id: string, text: string, images: BrowserImage[] = []) =>
      request(`${sessionUrl(id)}/messages`, { method: "POST", body: { text, images } }),

    sendBrowserResult: ({ id, callId, result }: BrowserResultParams) =>
      request(`${sessionUrl(id)}/browser/${callId}`, { method: "POST", body: result }),

    interrupt: (id: string) => request(`${sessionUrl(id)}/interrupt`, { method: "POST" }),

    // `keepalive` lets the DELETE outlive the page being closed.
    closeSession: (id: string) =>
      nativeFetch(sessionUrl(id), { method: "DELETE", keepalive: true }),

    subscribe: (id: string, handlers: ServerEventHandlers) =>
      subscribe(`${sessionUrl(id)}/events`, handlers),
  };
}

/**
 * Opens the SSE stream and resolves when the server confirms the subscription
 * (`ready`). Sending messages before that loses events.
 */
function subscribe(
  url: string,
  handlers: ServerEventHandlers,
): Promise<EventSource> {
  const es = new EventSource(url);

  for (const [event, handler] of Object.entries(handlers)) {
    es.addEventListener(event, (e) => {
      // EventSource also fires "error" (without data) when the connection drops.
      if (e instanceof MessageEvent && e.data) {
        (handler as (data: unknown) => void)(JSON.parse(e.data));
      }
    });
  }
  // The server ended the session: do not reconnect.
  es.addEventListener("closed", () => es.close());

  return new Promise((resolve, reject) => {
    const onReady = () => {
      es.removeEventListener("error", onFail);
      resolve(es);
    };
    const onFail = () => {
      es.removeEventListener(READY, onReady);
      es.close(); // without this, EventSource retries forever
      reject(new Error("Could not connect to the stream"));
    };
    es.addEventListener(READY, onReady, { once: true });
    es.addEventListener("error", onFail, { once: true });
  });
}

async function request<T = unknown>(url: string, { method, body }: RequestOptions): Promise<T> {
  // nativeFetch: harness traffic must not appear in network_requests.
  const res = await nativeFetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

import { useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "../shared/api";
import { errorMessage } from "../shared/errors";
import type {
  ActionSpec,
  BrowserImage,
  BrowserOutput,
  BrowserResult,
  BrowserTool,
  ChatItem,
  HistoryEntry,
  ModelOption,
  ServerEvents,
  SessionClient,
  ToolInput,
  UIAction,
} from "../shared/types";

type Session = { id: string; es: EventSource };

/** Runs a browser tool and returns what Claude will see. */
export type BrowserExecutor = (tool: BrowserTool, args: ToolInput) => Promise<BrowserOutput>;

export type ClaudeSessionOptions = {
  /** Base URL of the sessions server. */
  baseUrl: string;
  /** Claude's working directory; defaults to the server's. */
  cwd?: string;
  /** Who executes the tools (changes which ones the server registers). */
  client?: SessionClient;
  /** App actions; registered when the session is created. */
  actions?: Record<string, UIAction>;
  /** How a `browser_call` is executed. Without this, tools fail. */
  execute?: BrowserExecutor;
  /** Initial model (id or alias); undefined uses the CLI's default. */
  model?: string;
  /** Called when the model is changed, so the host can persist it. */
  onModelChange?: (model?: string) => void;
};

/**
 * Chat state for a Claude session. The session is created lazily with the
 * first message and closed on unmount. Claude operates the browser via
 * `browser_call`, which resolves `execute` (the page or the extension).
 */
export function useClaudeSession(options: ClaudeSessionOptions) {
  const { baseUrl, cwd, client: sessionClient } = options;
  const client = useMemo(() => createClient(baseUrl), [baseUrl]);
  const session = useRef<Promise<Session> | null>(null);
  // SSE callbacks live as long as the session: they always read the latest values.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [items, setItems] = useState<ChatItem[]>([]);
  const [busy, setBusy] = useState(false);
  // What `claude` reports it is running; `selected` is what the user picked.
  const [model, setModel] = useState<string>();
  const [selected, setSelected] = useState(options.model);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsError, setModelsError] = useState<string>();
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const loadingModels = useRef(false);
  // Set by `resume`: the next session continues that one instead of starting fresh.
  const resumeRef = useRef<HistoryEntry | null>(null);

  const append = (item: ChatItem) => setItems((xs) => [...xs, item]);
  const fail = (text: string) => {
    setBusy(false);
    append({ kind: "error", text });
  };

  async function start(): Promise<Session> {
    const specs = toActionSpecs(optionsRef.current.actions ?? {});
    const resume = resumeRef.current;
    resumeRef.current = null;
    const { id } = await client.createSession({
      cwd: resume?.cwd ?? cwd,
      resume: resume?.sessionId,
      actions: specs,
      client: sessionClient,
      model: selectedRef.current,
    });
    const es = await client.subscribe(id, {
      browser_call: (d) => void runBrowserCall(id, d),
      init: (d) => setModel(d.model),
      model: (d) => setModel(d.model ?? undefined),
      text: (d) => append({ kind: "assistant", text: d.text }),
      tool_use: (d) => append({ kind: "tool", name: d.name, input: d.input ?? {} }),
      result: () => setBusy(false),
      interrupted: () => {
        setBusy(false);
        append({ kind: "info", text: "Interrupted" });
      },
      error: (d) => fail(d.message),
      closed: () => {
        session.current = null;
        setBusy(false);
      },
    });
    return { id, es };
  }

  async function runBrowserCall(
    id: string,
    { callId, tool, args }: ServerEvents["browser_call"],
  ) {
    const result = await settleBrowserCall(() => {
      const execute = optionsRef.current.execute;
      if (!execute) throw new Error("This client does not execute browser tools.");
      return execute(tool, args);
    });
    // If sending fails, the server times the call out.
    await client.sendBrowserResult({ id, callId, result }).catch(() => {});
  }

  /** `display` is what the chat shows when it differs from what Claude receives. */
  async function send(text: string, images: BrowserImage[] = [], display = text) {
    append({ kind: "user", text: display, images });
    setBusy(true);
    try {
      session.current ??= start();
      const { id } = await session.current;
      await client.sendMessage(id, text, images);
    } catch (err) {
      session.current = null;
      fail(errorMessage(err));
    }
  }

  /** Models the server offers; asked for once, on demand (it is not free). */
  async function loadModels(): Promise<void> {
    if (loadingModels.current || models.length > 0) return;
    loadingModels.current = true;
    setModelsError(undefined);
    try {
      setModels(await client.listModels());
    } catch (err) {
      setModelsError(errorMessage(err));
    } finally {
      loadingModels.current = false;
    }
  }

  /** Switches model: now if there is a session, and for the next ones. */
  async function chooseModel(value?: string): Promise<void> {
    setSelected(value);
    setModel(undefined);
    optionsRef.current.onModelChange?.(value);
    try {
      const current = await session.current;
      if (current) setModel((await client.setModel(current.id, value)).model ?? undefined);
    } catch (err) {
      fail(errorMessage(err));
    }
  }

  async function interrupt() {
    try {
      const s = await session.current;
      if (s) await client.interrupt(s.id);
    } catch {
      // No active or already finished session: nothing to interrupt.
    }
  }

  /** Drops the current session and conversation; the next message starts a new one. */
  function reset() {
    resumeRef.current = null;
    const current = session.current;
    session.current = null;
    setItems([]);
    setBusy(false);
    current
      ?.then(({ id, es }) => {
        es.close();
        return client.closeSession(id);
      })
      .catch(() => {});
  }

  /** Loads a past session; the next message continues it. */
  async function resume(entry: HistoryEntry): Promise<void> {
    const past = await client.historyItems(entry.sessionId);
    reset();
    setItems(past);
    resumeRef.current = entry;
  }

  // Close the `claude` process on unmount or when the server changes. `pagehide`
  // covers what unmounting does not: closing the tab, reloading it, or closing
  // the extension panel (the DELETE with keepalive outlives the document).
  useEffect(() => {
    const close = () => {
      const current = session.current;
      session.current = null;
      current
        ?.then(({ id, es }) => {
          es.close();
          return client.closeSession(id);
        })
        // Best effort: the server may already be gone when the panel closes.
        .catch(() => {});
    };
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("pagehide", close);
      close();
    };
  }, [client]);

  // Another server offers other models (account and repo settings differ).
  useEffect(() => {
    setModels([]);
    setModelsError(undefined);
  }, [client]);

  return {
    items,
    busy,
    model,
    send,
    reset,
    resume,
    history: () => client.listHistory(),
    interrupt,
    models,
    modelsError,
    selectedModel: selected,
    loadModels,
    setModel: chooseModel,
  };
}

/** Serializable action metadata (without `run`) to register on the server. */
function toActionSpecs(actions: Record<string, UIAction>): ActionSpec[] {
  return Object.entries(actions).map(([name, { description, params }]) => ({
    name,
    description,
    params,
  }));
}

async function settleBrowserCall(run: () => Promise<BrowserOutput>): Promise<BrowserResult> {
  try {
    return { ok: true, ...(await run()) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

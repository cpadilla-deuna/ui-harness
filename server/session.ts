import { query, type Query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { dispatchIfHandled, type Handlers } from "../extension/src/shared/dispatch";
import { errorMessage } from "../extension/src/shared/errors";
import type { ActionSpec, BrowserImage, BrowserResult, ServerEvents, SessionClient } from "../extension/src/shared/types";
import { BrowserBridge } from "./browser-bridge";
import { createBrowserServer, systemPrompt } from "./browser-tools";
import { recordSession } from "./history";
import { MessageQueue } from "./message-queue";
import { claudePath } from "./models";

export type EventName = keyof ServerEvents;
export type Subscriber = <E extends EventName>(event: E, data: ServerEvents[E]) => void;

export type SessionInfo = {
  id: string;
  sessionId?: string;
  busy: boolean;
  cwd: string;
  /** Model in use; undefined while the CLI's default has not been reported. */
  model?: string;
};

type AssistantMessage = Extract<SDKMessage, { type: "assistant" }>;
type ResultMessage = Extract<SDKMessage, { type: "result" }>;

export interface SessionOptions {
  cwd: string;
  actions?: ActionSpec[];
  client?: SessionClient;
  model?: string;
  /** Claude Code session id to continue (from the history). */
  resume?: string;
}

/** A live `claude` process + its input queue + SSE subscribers. */
export class Session {
  readonly id = crypto.randomUUID();
  sessionId?: string;
  /** Selected model, or the one `claude` reported when it started. */
  model?: string;
  // Claude Code may merge several queued messages into a single turn, so `busy`
  // tracks the process's real activity, not a messages/results count.
  busy = false;

  private readonly queue = new MessageQueue();
  private readonly subscribers = new Set<Subscriber>();
  private readonly browser: BrowserBridge;
  private readonly claude: Query;
  private closed = false;

  readonly cwd: string;
  readonly client: SessionClient;

  constructor({ cwd, actions = [], client = "page", model, resume }: SessionOptions) {
    this.cwd = cwd;
    this.client = client;
    this.model = model;
    this.browser = new BrowserBridge(
      (call) => this.emit("browser_call", call),
      () => this.subscribers.size > 0,
    );
    this.claude = this.startClaude(actions, model, resume);
    void this.consume();
  }

  info(): SessionInfo {
    return {
      id: this.id,
      sessionId: this.sessionId,
      busy: this.busy,
      cwd: this.cwd,
      model: this.model,
    };
  }

  /** Changes the model for the next turns (undefined = the CLI's default). */
  async setModel(model?: string): Promise<void> {
    await this.claude.setModel(model);
    this.model = model;
    this.emit("model", { model: model ?? null });
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
      // With no browser connected, nobody will answer the pending calls.
      if (this.subscribers.size === 0) this.browser.rejectAll("The browser disconnected");
    };
  }

  send(text: string, images: BrowserImage[] = []): void {
    if (this.busy) this.emit("queued", { text });
    this.busy = true;
    this.queue.push(text, images);
  }

  resolveBrowserCall(callId: string, result: BrowserResult): boolean {
    return this.browser.settle(callId, result);
  }

  async interrupt(): Promise<void> {
    if (!this.busy) return;
    this.browser.rejectAll("Interrupted by the user");
    await this.claude.interrupt();
    this.emit("interrupted", {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.browser.rejectAll("Session closed");
    this.queue.close();
    try {
      this.claude.close();
    } catch {
      // The process already exited.
    }
    this.emit("closed", {});
    this.subscribers.clear();
  }

  private startClaude(actions: ActionSpec[], model?: string, resume?: string): Query {
    return query({
      prompt: this.queue,
      options: {
        cwd: this.cwd,
        pathToClaudeCodeExecutable: claudePath,
        // Undefined: whatever the CLI is configured to use.
        model,
        resume,
        // "default" asks permission for dangerous tools; "acceptEdits" accepts edits.
        permissionMode: "acceptEdits",
        // Loads CLAUDE.md, settings, skills, and MCP like the regular CLI.
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code", append: systemPrompt(this.client) },
        // Browser tools as an extra MCP server (executed in the browser).
        mcpServers: {
          browser: createBrowserServer({
            call: (tool, args) => this.browser.call(tool, args),
            actions,
            client: this.client,
          }),
        },
        allowedTools: ["mcp__browser__*"],
        // The extension already provides console/network/DOM tools. Hide the user's own
        // browser MCPs (inherited via settingSources) so Claude doesn't pick them and
        // get denied in this non-interactive session.
        disallowedTools: ["mcp__chrome-devtools__*"],
      },
    });
  }

  private emit<E extends EventName>(event: E, data: ServerEvents[E]): void {
    for (const fn of this.subscribers) fn(event, data);
  }

  /** Reads Claude's output in the background for the whole session. */
  private async consume(): Promise<void> {
    try {
      for await (const message of this.claude) this.handle(message);
    } catch (err) {
      if (!this.closed) this.emit("error", { message: errorMessage(err) });
    }
  }

  private readonly messageHandlers: Partial<Handlers<SDKMessage, void>> = {
    system: (message) => {
      if (message.subtype === "init") this.onInit(message.session_id, message.model);
    },
    assistant: (message) => this.onAssistant(message),
    result: (message) => this.onResult(message),
  };

  private handle(message: SDKMessage): void {
    dispatchIfHandled(this.messageHandlers, message);
  }

  private onInit(sessionId: string, model: string): void {
    // The CLI reports the resolved model, which an alias or the default hides.
    this.model = model;
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    if (this.client === "extension") recordSession(sessionId, this.cwd);
    this.emit("init", { sessionId, model });
  }

  private onAssistant(message: AssistantMessage): void {
    this.busy = true;
    for (const block of message.message.content) {
      if (block.type === "text") {
        this.emit("text", { text: block.text });
        continue;
      }
      if (block.type === "tool_use") {
        const input = block.input as Record<string, unknown>;
        this.emit("tool_use", { id: block.id, name: block.name, input });
      }
    }
  }

  private onResult(message: ResultMessage): void {
    this.busy = false;
    this.emit("result", {
      subtype: message.subtype,
      numTurns: message.num_turns,
      durationMs: message.duration_ms,
      costUsd: message.total_cost_usd,
      result: message.subtype === "success" ? message.result : undefined,
    });
  }
}

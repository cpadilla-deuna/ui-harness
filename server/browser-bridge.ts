import type { BrowserOutput, BrowserResult, BrowserTool, ImageMimeType, ToolInput } from "../extension/src/shared/types";

const TIMEOUT_MS = 30_000;
const MAX_IMAGE_BASE64 = 7_000_000; // ~5MB of binary data
const IMAGE_TYPES: ImageMimeType[] = ["image/jpeg", "image/png"];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

type PendingCall = {
  resolve: (output: BrowserOutput) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Emits the request to the browser (via SSE). */
export type EmitBrowserCall = (call: {
  callId: string;
  tool: BrowserTool;
  args: ToolInput;
}) => void;

/**
 * Request/response bridge over SSE + POST: the server emits `browser_call`
 * and waits for the browser to return the result with the same `callId`.
 */
export class BrowserBridge {
  private readonly pending = new Map<string, PendingCall>();

  constructor(
    private readonly emit: EmitBrowserCall,
    private readonly isConnected: () => boolean,
  ) {}

  call(tool: BrowserTool, args: ToolInput): Promise<BrowserOutput> {
    if (!this.isConnected())
      return Promise.reject(new Error("No browser is connected"));

    const callId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.settle(callId, { ok: false, error: timeoutMessage() }),
        TIMEOUT_MS,
      );
      this.pending.set(callId, { resolve, reject, timer });
      this.emit({ callId, tool, args });
    });
  }

  /** Delivers the browser's result. `false` if the call no longer exists. */
  settle(callId: string, result: BrowserResult): boolean {
    const call = this.pending.get(callId);
    if (!call) return false;

    this.pending.delete(callId);
    clearTimeout(call.timer);
    if (!result.ok) {
      call.reject(new Error(result.error));
      return true;
    }
    call.resolve({ text: result.text, image: result.image });
    return true;
  }

  rejectAll(reason: string): void {
    for (const callId of [...this.pending.keys()])
      this.settle(callId, { ok: false, error: reason });
  }
}

function timeoutMessage(): string {
  return `The browser did not respond within ${TIMEOUT_MS / 1000}s`;
}

/** Normalizes the body received from the browser (untrusted). */
export function parseBrowserResult(body: unknown): BrowserResult {
  const { ok, text: rawText, error, image } = (body ?? {}) as Record<string, unknown>;
  if (!ok) return { ok: false, error: String(error ?? "Browser error") };
  const text = String(rawText ?? "ok");
  if (image === undefined) return { ok: true, text };
  const parsed = parseImage(image);
  return parsed
    ? { ok: true, text, image: parsed }
    : { ok: true, text: `${text}\n(image discarded: invalid format or larger than 5MB)` };
}

function parseImage(raw: unknown): BrowserOutput["image"] | null {
  const { data, mimeType } = (raw ?? {}) as Record<string, unknown>;
  if (typeof data !== "string" || data.length > MAX_IMAGE_BASE64 || !BASE64.test(data)) return null;
  if (!IMAGE_TYPES.includes(mimeType as ImageMimeType)) return null;
  return { data, mimeType: mimeType as ImageMimeType };
}

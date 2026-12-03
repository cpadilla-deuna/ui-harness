import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BrowserImage } from "../extension/src/shared/types";

type Waiter = (result: IteratorResult<SDKUserMessage>) => void;

/**
 * Async queue of user messages: HTTP pushes, the SDK consumes.
 * Allows sending messages even while Claude is working.
 */
export class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter?: Waiter;
  private closed = false;

  push(text: string, images: BrowserImage[] = []): void {
    const message = toUserMessage(text, images);
    if (this.waiter) {
      this.wake({ value: message, done: false });
      return;
    }
    this.items.push(message);
  }

  close(): void {
    this.closed = true;
    this.wake({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return { next: () => this.next() };
  }

  private next(): Promise<IteratorResult<SDKUserMessage>> {
    const item = this.items.shift();
    if (item) return Promise.resolve({ value: item, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => (this.waiter = resolve));
  }

  private wake(result: IteratorResult<SDKUserMessage>): void {
    this.waiter?.(result);
    this.waiter = undefined;
  }
}

function toUserMessage(text: string, images: BrowserImage[]): SDKUserMessage {
  const content =
    images.length === 0
      ? text
      : [
          ...images.map((image) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: image.mimeType, data: image.data },
          })),
          { type: "text" as const, text },
        ];
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

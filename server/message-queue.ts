import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

type Waiter = (result: IteratorResult<SDKUserMessage>) => void;

/**
 * Async queue of user messages: HTTP pushes, the SDK consumes.
 * Allows sending messages even while Claude is working.
 */
export class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter?: Waiter;
  private closed = false;

  push(text: string): void {
    const message = toUserMessage(text);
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

function toUserMessage(text: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  };
}

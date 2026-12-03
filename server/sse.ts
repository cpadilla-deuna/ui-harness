import type { Session, Subscriber } from "./session";

const HEARTBEAT_MS = 15_000;
const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

/** SSE response that relays the session's events until it closes. */
export function sseResponse(session: Session, req: Request): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup(); // The client is already gone.
        }
      };

      const send: Subscriber = (event, data) => {
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        if (event === "closed") end();
      };

      const end = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };

      const unsubscribe = session.subscribe(send);
      // Periodic SSE comment so proxies/clients do not drop the connection.
      const heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      req.signal.addEventListener("abort", cleanup);

      const { id, sessionId, busy } = session.info();
      send("ready", { id, sessionId, busy });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

// POC: control Claude Code over HTTP with the Claude Agent SDK (streaming input) and
// respond via Server-Sent Events.
// Usage: bun run index.tsx [working-directory]
// Port: the first free one from 11000 (11000, 11001, …) so several repos can
// run at the same time; PORT=<n> forces one exact port.
//
// Each session is a live `claude` process + a message queue. Messages
// can be sent even while Claude is working.
//
// API:
//   GET    /about                              → {url, port, pid, cwd, name, branch, sessions}
//   GET    /models                             → [{value, displayName, description}]
//   POST   /sessions {cwd?, actions?, client?, model?} → {id}   creates a session
//   GET    /sessions                           → [{id, sessionId, busy, cwd, model}]
//   GET    /sessions/:id/events                → SSE         output stream
//   POST   /sessions/:id/messages      {text}  → 202         queues a message
//   POST   /sessions/:id/interrupt             → 202         interrupts the turn
//   POST   /sessions/:id/model        {model}  → 202         changes the model
//   POST   /sessions/:id/browser/:callId {ok, result?, error?} → 204
//                                                    browser_call result
//   DELETE /sessions/:id                       → 204         closes the session
//
// SSE events (event: <type>, data: JSON):
//   ready      {id, sessionId?, busy}               on connect
//   init       {sessionId, model}                   `claude` process initialized
//   text       {text}                               assistant text
//   tool_use   {id, name, input}                    tool call
//   result     {subtype, numTurns, durationMs, costUsd, result?}
//   queued     {text}                               message queued while Claude is busy
//   model      {model}                              model changed (null = default)
//   browser_call {callId, tool, args}              Claude asks to run something in the browser
//   interrupted {}
//   error      {message}
//   closed     {}
//
// Example:
//   ID=$(curl -s -XPOST localhost:11000/sessions | jq -r .id)
//   curl -N localhost:11000/sessions/$ID/events &
//   curl -XPOST localhost:11000/sessions/$ID/messages -d '{"text":"hello"}'

import { createAbout } from "./server/about";
import { corsFallback, withCors } from "./server/cors";
import { BASE_PORT, PORT_SPAN, serveOnFreePort } from "./server/ports";
import { createRoutes, fallback } from "./server/routes";
import type { Session } from "./server/session";

const defaultCwd = process.argv[2] ?? process.cwd();
// PORT pins an exact port (fails if busy); without it, scan upwards from 11000.
const pinnedPort = process.env.PORT ? Number(process.env.PORT) : undefined;
// Loopback only: the server runs `claude` against the repo and must not be exposed on the LAN.
const hostname = process.env.HOST ?? "127.0.0.1";
const sessions = new Map<string, Session>();
const startedAt = Date.now();

// The port is only known after binding, so /about reads it from the server.
let server: Bun.Server<undefined>;
const about = createAbout({
  cwd: defaultCwd,
  host: hostname,
  port: () => server.port ?? 0,
  sessions: () => sessions.size,
  startedAt,
});

server = serveOnFreePort({
  serve: {
    hostname,
    // SSE connections are long-lived: no idle timeout (the heartbeat keeps them alive).
    idleTimeout: 0,
    routes: withCors(createRoutes({ sessions, defaultCwd, about })),
    fetch: corsFallback(fallback),
  },
  basePort: pinnedPort ?? BASE_PORT,
  span: pinnedPort ? 1 : PORT_SPAN,
});

function shutdown() {
  for (const session of sessions.values()) session.close();
  server.stop(true);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.log(
  `Claude Code POC (HTTP + SSE) · http://${hostname}:${server.port} · default cwd: ${defaultCwd}`,
);

// CORS for clients that do not live on the server's origin: the Chrome
// extension (chrome-extension://…) and the app in dev (localhost).
//
// The server launches `claude` processes with permission to edit the repo, so the
// origin list is the boundary: by default only Chrome extensions and
// localhost; ALLOWED_ORIGINS sets it to exact origins (recommended).

type Handler = (req: never) => Response | Promise<Response>;
type Methods = Record<string, Handler>;

const CONFIGURED = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const PREFLIGHT_CACHE_SECONDS = 600;
const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function isAllowed(origin: string): boolean {
  if (CONFIGURED.length > 0) return CONFIGURED.includes(origin);
  return origin.startsWith("chrome-extension://") || LOCALHOST.test(origin);
}

/** Adds CORS headers if the origin is allowed (otherwise the browser blocks it). */
function applyCors(req: Request, res: Response): Response {
  const origin = req.headers.get("origin");
  // No Origin (curl, same-origin): nothing to do.
  if (!origin || !isAllowed(origin)) return res;
  res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.set("Vary", "Origin");
  return res;
}

const preflight = (req: Request): Response =>
  applyCors(
    req,
    new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": String(PREFLIGHT_CACHE_SECONDS),
      },
    }),
  );

const wrap =
  (handler: Handler) =>
  async (req: never): Promise<Response> =>
    applyCors(req as Request, await handler(req));

/** Wraps the Bun routes, adding CORS and a preflight for each one. */
export function withCors<T extends Record<string, unknown>>(routes: T): T {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(routes)) {
    if (typeof value === "function") {
      out[path] = wrap(value as Handler);
      continue;
    }
    const methods: Methods = { OPTIONS: preflight as Handler };
    for (const [method, handler] of Object.entries(value as Methods)) methods[method] = wrap(handler);
    out[path] = methods;
  }
  return out as T;
}

export const corsFallback = (fallback: (req: Request) => Response) => (req: Request) =>
  applyCors(req, fallback(req));

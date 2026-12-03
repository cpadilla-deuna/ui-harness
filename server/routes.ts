import { errorMessage } from "../extension/src/shared/errors";
import {
  MAX_IMAGE_BASE64_BYTES,
  MAX_MESSAGE_IMAGES,
  type BrowserImage,
  type SessionClient,
} from "../extension/src/shared/types";
import type { AboutReader } from "./about";
import { parseBrowserResult } from "./browser-bridge";
import { parseActions } from "./browser-tools";
import { historyCwd, historyItems, listHistory } from "./history";
import { listModels } from "./models";
import { Session } from "./session";
import { sseResponse } from "./sse";

type SessionRequest = Request & { params: { id: string } };
type SessionHandler<R> = (session: Session, req: R) => Response | Promise<Response>;

const json = (data: unknown, status = 200) => Response.json(data, { status });
const noContent = () => new Response(null, { status: 204 });
const notFound = (error: string) => json({ error }, 404);
const readJson = (req: Request): Promise<Record<string, unknown>> =>
  req.json().then((body) => body ?? {}).catch(() => ({}));

/** Non-empty string, or undefined (= the server's default). */
const optionalText = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
};

const IMAGE_TYPES = new Set<string>(["image/png", "image/jpeg"]);

/** Validates the images of a message; returns an error message when invalid. */
function parseImages(value: unknown): BrowserImage[] | string {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_IMAGES) {
    return `\`images\` must be an array of at most ${MAX_MESSAGE_IMAGES}`;
  }
  const images: BrowserImage[] = [];
  for (const item of value) {
    const { data, mimeType } = (item ?? {}) as Record<string, unknown>;
    if (typeof data !== "string" || !data || data.length > MAX_IMAGE_BASE64_BYTES) {
      return "invalid or too large image";
    }
    if (typeof mimeType !== "string" || !IMAGE_TYPES.has(mimeType)) {
      return "unsupported image type (png or jpeg)";
    }
    images.push({ data, mimeType: mimeType as BrowserImage["mimeType"] });
  }
  return images;
}

export interface RoutesOptions {
  sessions: Map<string, Session>;
  defaultCwd: string;
  about: AboutReader;
}

/** HTTP routes of the sessions server. See the API in ../index.tsx. */
export function createRoutes({ sessions, defaultCwd, about }: RoutesOptions) {
  // Resolves `:id` to a session or responds 404.
  const withSession =
    <R extends SessionRequest>(handler: SessionHandler<R>) =>
    (req: R) => {
      const session = sessions.get(req.params.id);
      return session ? handler(session, req) : notFound("session not found");
    };

  return {
    // Who am I: port, pid and the repo this instance serves. Clients probe the
    // 11000+ range with this to list the running servers.
    "/about": {
      GET: async () => json(await about()),
    },

    // Models this `claude` can run (account + repo settings). The first call
    // starts a short `claude` process to ask; the answer is cached per cwd.
    "/models": {
      GET: async () => {
        try {
          return json(await listModels(defaultCwd));
        } catch (err) {
          return json({ error: errorMessage(err) }, 503);
        }
      },
    },

    "/sessions": {
      GET: () => json([...sessions.values()].map((s) => s.info())),

      POST: async (req: Request) => {
        const body = await readJson(req);
        const cwd = optionalText(body.cwd) ?? defaultCwd;
        const client: SessionClient = body.client === "extension" ? "extension" : "page";
        const session = new Session({
          cwd,
          actions: parseActions(body.actions),
          client,
          model: optionalText(body.model),
          resume: optionalText(body.resume),
        });
        sessions.set(session.id, session);
        return json(
          { id: session.id, cwd: session.cwd, client: session.client, model: session.model },
          201,
        );
      },
    },

    // Past sessions created by the extension (not the CLI's own).
    "/history": {
      GET: async () => json(await listHistory()),
    },

    "/history/:sessionId": {
      GET: async (req: Bun.BunRequest<"/history/:sessionId">) => {
        const cwd = await historyCwd(req.params.sessionId);
        if (!cwd) return notFound("session not found in the history");
        return json(await historyItems(req.params.sessionId, cwd));
      },
    },

    "/sessions/:id": {
      DELETE: withSession((session) => {
        session.close();
        sessions.delete(session.id);
        return noContent();
      }),
    },

    "/sessions/:id/events": {
      GET: withSession(sseResponse),
    },

    "/sessions/:id/messages": {
      POST: withSession(async (session, req) => {
        const { text, images } = await readJson(req);
        const message = typeof text === "string" ? text.trim() : "";
        const parsed = parseImages(images);
        if (typeof parsed === "string") return json({ error: parsed }, 400);
        if (!message && parsed.length === 0) return json({ error: "missing `text`" }, 400);
        session.send(message || "See the attached image(s).", parsed);
        return json({ queued: true }, 202);
      }),
    },

    // Changes the model mid-session: it applies to the next turns.
    "/sessions/:id/model": {
      POST: withSession(async (session, req) => {
        const { model } = await readJson(req);
        const value = optionalText(model);
        try {
          await session.setModel(value);
        } catch (err) {
          return json({ error: errorMessage(err) }, 400);
        }
        return json({ model: value ?? null }, 202);
      }),
    },

    "/sessions/:id/interrupt": {
      POST: withSession(async (session) => {
        await session.interrupt();
        return json({ interrupted: true }, 202);
      }),
    },

    "/sessions/:id/browser/:callId": {
      POST: withSession(async (session, req: Bun.BunRequest<"/sessions/:id/browser/:callId">) => {
        const result = parseBrowserResult(await readJson(req));
        return session.resolveBrowserCall(req.params.callId, result)
          ? noContent()
          : notFound("call not found or expired");
      }),
    },
  };
}

export const fallback = () => notFound("not found");

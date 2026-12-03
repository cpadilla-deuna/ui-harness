// `GET /about`: identity card of this instance. Several servers run at once
// (one per repo, ports 11000+); clients probe the range and use what this
// returns — above all `cwd` — to let the dev pick the right one.

import { basename, dirname, join, resolve } from "node:path";
import { SERVICE_ID, type AboutInfo } from "../extension/src/shared/types";

export type AboutContext = {
  /** Default cwd of new sessions. */
  cwd: string;
  host: string;
  /** Read at request time: the port is only known once bound. */
  port: () => number;
  sessions: () => number;
  startedAt: number;
};

export type AboutReader = () => Promise<AboutInfo>;

export function createAbout(ctx: AboutContext): AboutReader {
  const cwd = resolve(ctx.cwd);
  return async () => {
    const port = ctx.port();
    return {
      service: SERVICE_ID,
      url: `http://${ctx.host}:${port}`,
      host: ctx.host,
      port,
      pid: process.pid,
      cwd,
      name: basename(cwd) || cwd,
      // Read per request: the dev switches branches while the server runs.
      branch: await gitBranch(cwd),
      sessions: ctx.sessions(),
      startedAt: new Date(ctx.startedAt).toISOString(),
      uptimeMs: Date.now() - ctx.startedAt,
    };
  };
}

/** Current branch of the repo containing `dir` (walks up), or undefined. */
async function gitBranch(dir: string): Promise<string | undefined> {
  for (let current = dir; ; current = dirname(current)) {
    const head = await readHead(join(current, ".git"));
    if (head) return head;
    if (dirname(current) === current) return undefined;
  }
}

async function readHead(gitPath: string): Promise<string | undefined> {
  const text = await read(join(gitPath, "HEAD"));
  // Worktrees and submodules: `.git` is a file pointing at the real git dir.
  const link = text === undefined ? await read(gitPath) : undefined;
  const gitdir = link?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  const head = text ?? (gitdir ? await read(join(resolve(dirname(gitPath), gitdir), "HEAD")) : undefined);
  if (!head) return undefined;
  const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/m)?.[1]?.trim();
  // Detached HEAD: the short commit is still a useful label.
  return ref || head.trim().slice(0, 7) || undefined;
}

const read = (path: string): Promise<string | undefined> =>
  Bun.file(path)
    .text()
    .catch(() => undefined);

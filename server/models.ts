// Models the `claude` CLI can use here. The list depends on the account and on
// the repo's settings (`availableModels`), so it is asked to the Agent SDK with
// a throwaway session and cached per cwd: the probe starts a `claude` process.

import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ModelOption } from "../extension/src/shared/types";

/** Path of the `claude` executable on PATH; undefined lets the SDK use its own. */
export const claudePath = Bun.which("claude") ?? undefined;
const PROBE_TIMEOUT_MS = 20_000;

const cache = new Map<string, Promise<ModelOption[]>>();

/** Models available in `cwd` (cached; a failed probe is not kept). */
export function listModels(cwd: string): Promise<ModelOption[]> {
  const hit = cache.get(cwd);
  if (hit) return hit;
  const pending = probe(cwd).catch((err) => {
    cache.delete(cwd);
    throw err;
  });
  cache.set(cwd, pending);
  return pending;
}

async function probe(cwd: string): Promise<ModelOption[]> {
  const claude = query({
    prompt: idle(),
    options: {
      cwd,
      pathToClaudeCodeExecutable: claudePath,
      // Same sources as a real session: they decide which models are allowed.
      settingSources: ["user", "project", "local"],
    },
  });
  try {
    const models = await withTimeout(claude.supportedModels(), PROBE_TIMEOUT_MS);
    return models.map(({ value, displayName, description, resolvedModel }) => ({
      value,
      displayName,
      description,
      resolvedModel,
    }));
  } finally {
    try {
      claude.close();
    } catch {
      // The process already exited.
    }
  }
}

/** Input that never produces a message: the probe only reads metadata. */
async function* idle(): AsyncGenerator<SDKUserMessage> {
  await new Promise<void>(() => {});
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`\`claude\` did not answer in ${ms}ms`)), ms),
    ),
  ]);
}

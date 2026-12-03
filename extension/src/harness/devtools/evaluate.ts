// Runs arbitrary JS in the page (dev only). Expression or async function body;
// helpers $ref(ref) and $fiber(ref) available.

import { findByRef } from "../browser/snapshot";
import { errorMessage } from "../../shared/errors";
import { fiberOf } from "./react";
import { redactDeep } from "./redact";
import { stringify, toSafe } from "./serialize";

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => AsyncFn;

const HELPERS = ["$ref", "$fiber"];

export async function evaluate(code: string): Promise<string> {
  const fn = compile(code);
  const $ref = (ref: string) => findByRef(ref);
  const $fiber = (ref: string) => fiberOf(findByRef(ref));
  const started = performance.now();
  const result = await fn($ref, $fiber);
  const elapsed = Math.round(performance.now() - started);
  const safe = redactDeep(toSafe(result, { maxDepth: 5, maxKeys: 80, maxString: 2000 }));
  return `Result (${elapsed}ms):\n${stringify(safe)}`;
}

/** First as an expression (`return (code)`); if it doesn't compile, as a body. */
function compile(code: string): AsyncFn {
  try {
    return new AsyncFunction(...HELPERS, `"use strict";\nreturn (\n${code}\n);`);
  } catch (err) {
    if (isCspError(err)) throw cspError();
    try {
      return new AsyncFunction(...HELPERS, `"use strict";\n${code}`);
    } catch (inner) {
      if (isCspError(inner)) throw cspError();
      throw new Error(`Syntax error: ${errorMessage(inner)}`);
    }
  }
}

function isCspError(err: unknown): boolean {
  return err instanceof EvalError || (err instanceof Error && /Content Security Policy|unsafe-eval/i.test(err.message));
}

function cspError(): Error {
  return new Error("The page's CSP blocks eval ('unsafe-eval'); use inspect/storage/network instead.");
}

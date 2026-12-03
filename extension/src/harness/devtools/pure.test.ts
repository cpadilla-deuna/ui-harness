import { describe, expect, test } from "bun:test";
import { RingBuffer, idGenerator } from "./buffer";
import {
  REDACTED,
  configureRedaction,
  isSensitiveKey,
  redactBody,
  redactDeep,
  redactHeaders,
  redactUrl,
  scrubString,
} from "./redact";
import { limitOutput, toSafe } from "./serialize";
import { decodeMappings, lookup } from "./sourcemap";
import { appFrames, parseStack } from "./stack";

describe("redact", () => {
  test("sensitive keys by word or fragment, without common false positives", () => {
    for (const k of ["password", "accessToken", "x-api-key", "client_secret", "sessionId", "cardNumber", "cvv", "auth"])
      expect(isSensitiveKey(k)).toBe(true);
    for (const k of ["author", "panel", "company", "createdAt", "text", "done", "id"])
      expect(isSensitiveKey(k)).toBe(false);
  });

  test("headers, urls and bodies", () => {
    expect(redactHeaders({ Authorization: "Bearer abc", accept: "json" })).toEqual({ Authorization: REDACTED, accept: "json" });
    expect(redactUrl("/api?token=abc&page=2#x")).toBe(`/api?token=${REDACTED}&page=2#x`);
    expect(JSON.parse(redactBody('{"user":{"password":"x","name":"ana"}}'))).toEqual({ user: { password: REDACTED, name: "ana" } });
    expect(redactBody("password=x&user=ana", "application/x-www-form-urlencoded")).toBe(`password=${REDACTED}&user=ana`);
  });

  test("scrubs Bearer, JWT and Luhn-valid cards; timestamps intact", () => {
    expect(scrubString("Authorization: Bearer abcdefghijkl")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(scrubString("t=eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl")).toBe(`t=${REDACTED}`);
    expect(scrubString("pan 4111 1111 1111 1111")).toBe(`pan ${REDACTED}`);
    expect(scrubString("createdAt 1731800000000")).toBe("createdAt 1731800000000");
  });

  test("config extra", () => {
    configureRedaction({ keys: ["merchantId"], headers: ["x-deuna-key"] });
    expect(redactDeep({ merchantId: "m1", other: 1 })).toEqual({ merchantId: REDACTED, other: 1 });
    expect(redactHeaders({ "X-Deuna-Key": "k" })).toEqual({ "X-Deuna-Key": REDACTED });
    configureRedaction({});
  });
});

describe("serialize", () => {
  test("cycles, depth, Map/Set, Error, functions", () => {
    const a: Record<string, unknown> = { n: 1 };
    a.self = a;
    expect(toSafe(a)).toEqual({ n: 1, self: "[Circular]" });
    expect(toSafe({ a: { b: { c: { d: { e: 1 } } } } }, { maxDepth: 2 })).toEqual({ a: { b: "[Object]" } });
    expect(toSafe(new Map([["k", 1]]))).toEqual({ "[[type]]": "Map", k: 1 });
    expect(toSafe(new Set([1, 2]))).toEqual([1, 2]);
    expect((toSafe(new TypeError("x")) as { name: string }).name).toBe("TypeError");
    expect(toSafe(function save() {})).toBe("[Function save]");
    expect(toSafe(undefined)).toBe("[undefined]");
  });

  test("limitOutput cuts by line and notes it", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const out = limitOutput(text, 100);
    expect(out.length).toBeLessThan(200);
    expect(out).toContain("output truncated");
  });
});

describe("buffer", () => {
  test("ring buffer and ids", () => {
    const b = new RingBuffer<number>(2);
    [1, 2, 3].forEach((n) => b.push(n));
    expect(b.values()).toEqual([2, 3]);
    const id = idGenerator("r");
    expect([id(), id()]).toEqual(["r1", "r2"]);
    expect(id.seq("r12")).toBe(12);
    expect(id.current()).toBe(2);
  });
});

describe("stack", () => {
  test("parses Chrome and Firefox stacks and filters libraries", () => {
    const chrome = `Error
    at saveTodo (http://localhost:5173/src/db.ts?t=1:42:7)
    at async run (http://localhost:5173/src/db.ts:30:3)
    at http://localhost:5173/node_modules/.vite/deps/react-dom.js:10:1
    at commitRoot (http://localhost:5173/node_modules/.vite/deps/chunk-ABC.js:1:1)`;
    const frames = parseStack(chrome);
    expect(frames[0]).toEqual({ fn: "saveTodo", url: "http://localhost:5173/src/db.ts?t=1", line: 42, col: 7 });
    expect(frames[1]?.fn).toBe("run");
    expect(appFrames(frames).map((f) => f.fn)).toEqual(["saveTodo", "run"]);

    const firefox = parseStack("handleSave@http://localhost:5173/src/App.tsx:88:5\n@http://localhost:5173/src/main.tsx:1:1");
    expect(firefox[0]).toMatchObject({ fn: "handleSave", line: 88 });
    expect(firefox[1]?.fn).toBe("(anonymous)");
  });
});

describe("sourcemap", () => {
  test("decodes VLQ and looks up the original position", () => {
    // Line 1: col 0 → src0 L1 C0 ; col 10 → src0 L3 C4. Line 2: col 2 → src1 L10 C0.
    const lines = decodeMappings("AAAA,UAEI;EACVA");
    expect(lines[0]).toEqual([
      [0, 0, 0, 0],
      [10, 0, 2, 4],
    ]);
    const map = { sources: ["/src/App.tsx", "/src/db.ts"], lines };
    expect(lookup(map, { line: 1, col: 12 })).toEqual({ source: "/src/App.tsx", line: 3, col: 5 });
    expect(lookup(map, { line: 1, col: 1 })).toEqual({ source: "/src/App.tsx", line: 1, col: 1 });
    expect(lookup(map, { line: 3, col: 1 })).toBeNull();
  });
});

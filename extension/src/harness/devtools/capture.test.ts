// Fetch and console capture with a minimal browser-like environment on Bun.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const server = Bun.serve({
  port: 0,
  routes: {
    "/ok": () => Response.json({ id: 1, token: "secret" }, { headers: { "x-request-id": "req-123" } }),
    "/fail": () => new Response("boom", { status: 500 }),
  },
});
const base = `http://localhost:${server.port}`;

// Simulates window/location before loading the modules (they capture the native window.fetch).
const g = globalThis as unknown as Record<string, unknown>;
g.window = globalThis;
g.location = new URL(`${base}/app`);

let network: typeof import("./network");
let consoleMod: typeof import("./console");

beforeAll(async () => {
  network = await import("./network");
  consoleMod = await import("./console");
  network.installNetwork();
  consoleMod.installConsole();
});

afterAll(() => server.stop(true));

describe("network", () => {
  test("records successful fetch with body, headers and correlation, redacting", async () => {
    const res = await fetch(`${base}/ok?api_key=k1`, { headers: { Authorization: "Bearer abcdefghijk" } });
    expect(await res.json()).toEqual({ id: 1, token: "secret" }); // the app receives the body intact
    await Bun.sleep(10);

    const list = await network.listRequests({ url: "/ok" });
    expect(list).toContain("GET /ok?api_key=[REDACTED]");
    expect(list).toContain("→ 200");
    expect(list).toContain("x-request-id=req-123");

    const id = /\b(r\d+) GET \/ok/.exec(list)?.[1];
    const detail = await network.requestDetail(id!);
    expect(detail).toContain("authorization: [REDACTED]");
    expect(detail).toContain('"token":"[REDACTED]"');
    expect(detail).not.toContain("secret");
    expect(detail).not.toContain("abcdefghijk");
  });

  test("filters failed requests and network errors", async () => {
    await fetch(`${base}/fail`, { method: "POST", body: JSON.stringify({ password: "p" }) });
    await fetch("http://localhost:1/nope").catch(() => {});
    await Bun.sleep(10);
    const failed = await network.listRequests({ status: "failed" });
    expect(failed).toContain("POST /fail → 500");
    expect(failed).toMatch(/GET http:\/\/localhost:1\/nope ✗/);
    expect(failed).not.toContain("/ok");
  });
});

describe("console", () => {
  test("captures, deduplicates and redacts", async () => {
    console.error("failed to save", { password: "x", id: 7 });
    console.error("failed to save", { password: "x", id: 7 });
    console.warn("heads up");

    const out = await consoleMod.listLogs({ level: "error", search: "save" });
    expect(out).toContain("×2");
    expect(out).toContain('"password":"[REDACTED]"');
    expect(out).toContain('"id":7');
    expect(await consoleMod.listLogs({ level: "warn" })).toContain("heads up");
  });
});

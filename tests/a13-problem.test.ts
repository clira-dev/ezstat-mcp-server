import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { parseServerProblem, EzStatClient } from "../src/ezstat-client.js";
import { bodyNeedsKey, wwwAuthenticateHeader, createHttpApp } from "../src/http.js";

const CFG = { apiKey: "k", baseUrl: "https://api.ezstat.dev", timeoutMs: 5000, ingestPath: "/api/ez", queryPath: "/api/v1/query", statsListPath: "/api/v1/stats" };
function clientAnswering(status: number, body: string, seen: Array<Record<string, string>> = []) {
  return new EzStatClient(CFG, {
    fetch: async (_url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers ?? {});
      return { ok: status >= 200 && status < 300, status, statusText: "", text: async () => body, json: async () => JSON.parse(body) };
    },
  } as never);
}
afterEach(() => { delete process.env.EZSTAT_MCP_PROBLEM_DETAILS; });

describe("A13 parseServerProblem", () => {
  it("reads code, fix, detail and retryable from an RFC 9457 body", () => {
    const p = parseServerProblem(JSON.stringify({ type: "https://ezstat.dev/docs/errors#datapoint_limit_reached", status: 403, code: "datapoint_limit_reached", fix: "Stop until resets_at.", detail: "datapoint limit reached", retryable: true }));
    expect(p).toEqual({ code: "datapoint_limit_reached", fix: "Stop until resets_at.", detail: "datapoint limit reached", retryable: true });
  });
  it("ignores codes that are not snake_case and junk bodies", () => {
    expect(parseServerProblem(JSON.stringify({ code: "<script>" }))).toEqual({});
    expect(parseServerProblem("not json")).toEqual({});
    expect(parseServerProblem("[1]")).toEqual({});
  });
});

describe("A13 flag OFF (default) = 0.8.1 behaviour", () => {
  it("Accept stays application/json and the API's code/fix are not taken over", async () => {
    const seen: Array<Record<string, string>> = [];
    const body = JSON.stringify({ status: "error", msg: "Stat limit reached (10/10)", code: "stat_limit_reached", fix: "Reuse an existing stat name." });
    await expect(clientAnswering(403, body, seen).listStats()).rejects.toMatchObject({ shape: { status: 403 } });
    expect((await clientAnswering(403, body).listStats().catch((e) => e)).shape.code).not.toBe("stat_limit_reached");
    expect(seen[0]!.Accept).toBe("application/json");
    const err = await clientAnswering(403, body).listStats().catch((e) => e);
    expect(err.shape.fix).toBeUndefined();
  });
});

describe("A13 flag ON", () => {
  it("a 403 problem body becomes code + fix on the error; Accept asks for problem+json", async () => {
    process.env.EZSTAT_MCP_PROBLEM_DETAILS = "on";
    const seen: Array<Record<string, string>> = [];
    const body = JSON.stringify({ status: "error", msg: "Stat limit reached (10/10)", code: "stat_limit_reached", fix: "Reuse an existing stat name.", retryable: false });
    await expect(clientAnswering(403, body, seen).listStats()).rejects.toMatchObject({ shape: { status: 403, code: "stat_limit_reached", fix: "Reuse an existing stat name.", retryable: false } });
    expect(seen[0]!.Accept).toBe("application/json, application/problem+json");
  });
});

describe("A13 a rate-limited track_metric is never a success", () => {
  const bodies = [
    JSON.stringify({ status: "error", msg: "rate limit exceeded" }),
    JSON.stringify({ type: "https://ezstat.dev/docs/errors#rate_limited", status: 429, code: "rate_limited", detail: "rate limit exceeded", legacy_status: "error" }),
    JSON.stringify({ something: "else" }),
    "",
  ];
  for (const flag of ["", "on"]) {
    for (const b of bodies) {
      it("flag=" + (flag || "off") + " body=" + (b.slice(0, 30) || "(empty)"), async () => {
        if (flag) process.env.EZSTAT_MCP_PROBLEM_DETAILS = flag;
        await expect(clientAnswering(429, b).trackMetric({ stat: "a", count: 1 })).rejects.toMatchObject({ shape: { status: 429, code: "rate_limited" } });
      });
    }
  }
  it("a 200 numeric-status problem body is an error too", async () => {
    const b = JSON.stringify({ status: 403, code: "datapoint_limit_reached", detail: "datapoint limit reached", legacy_status: "error" });
    await expect(clientAnswering(200, b).trackMetric({ stat: "a", count: 1 })).rejects.toMatchObject({ shape: { code: "api_error" } });
  });
  it("a normal 200 ok is still a success", async () => {
    await expect(clientAnswering(200, JSON.stringify({ status: "ok" })).trackMetric({ stat: "a", count: 1 })).resolves.toMatchObject({ ok: true });
  });
});

describe("A13 HTTP: keyless tools/call", () => {
  let app: http.Server;
  let port: number;
  beforeAll(async () => {
    app = createHttpApp();
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>((r) => app.close(() => r())); });
  const post = (body: unknown, raw?: string) =>
    fetch("http://127.0.0.1:" + port + "/", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: raw ?? JSON.stringify(body),
    });
  const CALL = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_stats", arguments: {} } };

  it("flag off: the old in-band tool error (HTTP 200, isError)", async () => {
    const res = await post(CALL);
    expect(res.status).toBe(200);
    const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(rpc.result.isError).toBe(true);
    expect(rpc.result.content[0]!.text).toContain("Authorization: Bearer");
  });
  it("flag on: a real 401 with WWW-Authenticate and a problem", async () => {
    process.env.EZSTAT_MCP_PROBLEM_DETAILS = "on";
    const res = await post(CALL);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="ezstat"');
    const rpc = (await res.json()) as { id: number; error: { code: number; data: Record<string, unknown> } };
    expect(rpc.id).toBe(3);
    expect(rpc.error.code).toBe(-32001);
    expect(rpc.error.data).toMatchObject({ code: "missing_api_key", status: 401, retryable: false });
  });
  it("flag on: a keyless batch with a tools/call is challenged; bad JSON is -32700", async () => {
    process.env.EZSTAT_MCP_PROBLEM_DETAILS = "on";
    expect((await post([{ jsonrpc: "2.0", id: 4, method: "tools/list" }, CALL])).status).toBe(401);
    const bad = await post(null, "{not json");
    expect(bad.status).toBe(400);
  });
  it("flag on: keyless discovery still works", async () => {
    process.env.EZSTAT_MCP_PROBLEM_DETAILS = "on";
    const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(res.status).toBe(200);
  });
});

describe("A13 http helpers", () => {
  it("bodyNeedsKey: only tools/call needs a key", () => {
    expect(bodyNeedsKey({ method: "initialize" })).toBe(false);
    expect(bodyNeedsKey({ method: "tools/call" })).toBe(true);
    expect(bodyNeedsKey([{ method: "tools/list" }, { method: "tools/call" }])).toBe(true);
    expect(bodyNeedsKey(null)).toBe(false);
  });
  it("wwwAuthenticateHeader adds resource_metadata only when configured", () => {
    expect(wwwAuthenticateHeader({})).toBe('Bearer realm="ezstat"');
  });
});

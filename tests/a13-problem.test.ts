import { describe, it, expect } from "vitest";
import { parseServerProblem, EzStatClient } from "../src/ezstat-client.js";
import { bodyNeedsKey, wwwAuthenticateHeader } from "../src/http.js";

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
  it("scrubs key-like strings out of fix and detail", () => {
    const p = parseServerProblem(JSON.stringify({ code: "invalid_api_key", detail: "bad key ss_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456" }));
    expect(p.detail).not.toContain("ss_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
  });
});

describe("A13 the client surfaces the API's code and fix", () => {
  it("a 403 problem body becomes code + fix on the error", async () => {
    const body = JSON.stringify({ status: "error", msg: "Stat limit reached (10/10)", code: "stat_limit_reached", fix: "Reuse an existing stat name.", retryable: false });
    const client = new EzStatClient(
      { apiKey: "k", baseUrl: "https://api.ezstat.dev", timeoutMs: 5000, ingestPath: "/api/ez", queryPath: "/api/v1/query", statsListPath: "/api/v1/stats" },
      { fetch: async () => ({ ok: false, status: 403, statusText: "Forbidden", text: async () => body, json: async () => JSON.parse(body) }) },
    );
    await expect(client.listStats()).rejects.toMatchObject({ shape: { status: 403, code: "stat_limit_reached", fix: "Reuse an existing stat name.", retryable: false } });
  });
});

describe("A13 http helpers", () => {
  it("bodyNeedsKey: only tools/call needs a key", () => {
    expect(bodyNeedsKey({ method: "initialize" })).toBe(false);
    expect(bodyNeedsKey({ method: "tools/list" })).toBe(false);
    expect(bodyNeedsKey({ method: "tools/call" })).toBe(true);
    expect(bodyNeedsKey([{ method: "tools/list" }, { method: "tools/call" }])).toBe(true);
    expect(bodyNeedsKey(null)).toBe(false);
  });
  it("wwwAuthenticateHeader adds resource_metadata only when configured", () => {
    expect(wwwAuthenticateHeader({})).toBe('Bearer realm="ezstat"');
    expect(wwwAuthenticateHeader({ EZSTAT_MCP_RESOURCE_METADATA_URL: "https://mcp.ezstat.dev/.well-known/oauth-protected-resource" }))
      .toBe('Bearer realm="ezstat", resource_metadata="https://mcp.ezstat.dev/.well-known/oauth-protected-resource"');
  });
});

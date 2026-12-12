/**
 * A30 (agent-first): per-connection least privilege, OFF unless EZSTAT_MCP_TOOL_FILTER=on.
 * ?readonly (bare = true) drops write tools; ?tools=a,b keeps only named tools; headers
 * X-EzStat-MCP-Readonly / X-EzStat-MCP-Tools combine with the query strictly. Unknown names and
 * empty results are refused with -32602.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createHttpApp, parseToolFilter } from "../src/http.js";
import { toolAllowed, TOOL_NAMES, TOOL_READ_ONLY } from "../src/server.js";
import { EzStatClient } from "../src/ezstat-client.js";

const READ_TOOLS = ["ask_ezstat", "read_stat", "list_stats", "list_alerts"];
let backendCalls = 0;

describe("A30 tool filter over HTTP", () => {
  let app: http.Server;
  let port: number;
  beforeAll(async () => {
    app = createHttpApp({
      makeClient: (apiKey: string) =>
        new EzStatClient(
          { apiKey, baseUrl: "https://api.ezstat.dev", timeoutMs: 5000, ingestPath: "/api/ez", queryPath: "/api/v1/query", statsListPath: "/api/v1/stats" },
          { fetch: async () => { backendCalls++; return { ok: true, status: 200, statusText: "OK", text: async () => "{\"status\":\"ok\"}", json: async () => ({ status: "ok" }) }; } } as never,
        ),
    });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>((r) => app.close(() => r())); });
  beforeEach(() => { process.env.EZSTAT_MCP_TOOL_FILTER = "on"; backendCalls = 0; });
  afterEach(() => { delete process.env.EZSTAT_MCP_TOOL_FILTER; });

  async function rpc(query: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch("http://127.0.0.1:" + port + "/" + query, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  const list = async (query = "", headers: Record<string, string> = {}) => {
    const r = await rpc(query, { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers);
    return { ...r, names: ((r.body.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort() };
  };

  it("switch off (default): params are ignored, all 7 tools", async () => {
    delete process.env.EZSTAT_MCP_TOOL_FILTER;
    expect((await list("?readonly=true&tools=list_stats")).names).toEqual([...TOOL_NAMES].sort());
    expect((await list("?tools=drop_database")).status).toBe(200);
  });
  it("no filter: all 7 tools", async () => {
    expect((await list()).names).toEqual([...TOOL_NAMES].sort());
  });
  it("?readonly=true and a bare ?readonly both mean read tools only", async () => {
    expect((await list("?readonly=true")).names).toEqual([...READ_TOOLS].sort());
    expect((await list("?readonly")).names).toEqual([...READ_TOOLS].sort());
    expect((await list("?readonly=")).names).toEqual([...READ_TOOLS].sort());
  });
  it("?tools=list_stats,read_stat: only those", async () => {
    expect((await list("?tools=list_stats,read_stat")).names).toEqual(["list_stats", "read_stat"]);
  });
  it("readonly and tools combine; a write tool named in tools is still dropped", async () => {
    expect((await list("?readonly=1&tools=track_metric,list_stats")).names).toEqual(["list_stats"]);
  });
  it("query and header combine strictly", async () => {
    expect((await list("?readonly=false", { "x-ezstat-mcp-readonly": "true" })).names).toEqual([...READ_TOOLS].sort());
    expect((await list("?tools=list_stats,read_stat", { "x-ezstat-mcp-tools": "read_stat,track_metric" })).names).toEqual(["read_stat"]);
  });
  it("a combination that leaves no tools is refused", async () => {
    const r = await list("?readonly=1&tools=track_metric");
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe(-32602);
  });
  it("unknown tool name -> 400 / -32602 listing valid names; bad readonly -> 400", async () => {
    const r = await list("?tools=list_stats,drop_database");
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/drop_database/);
    expect((await list("?readonly=maybe")).status).toBe(400);
  });
  it("a filtered-out write tool cannot be called and never reaches the backend", async () => {
    const r = await rpc("?readonly", { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "track_metric", arguments: { stat: "a", count: 1 } } }, { authorization: "Bearer test-key" });
    expect(JSON.stringify(r.body)).toMatch(/Tool track_metric not found/);
    expect(backendCalls).toBe(0);
  });
});

describe("A30 helpers", () => {
  it("toolAllowed", () => {
    expect(toolAllowed("x", { readOnlyHint: false }, undefined)).toBe(true);
    expect(toolAllowed("x", { readOnlyHint: false }, { readonly: true })).toBe(false);
    expect(toolAllowed("x", undefined, { readonly: true })).toBe(false);
    expect(toolAllowed("x", { readOnlyHint: true }, { tools: ["y"] })).toBe(false);
  });
  it("parseToolFilter honours the switch", () => {
    expect(parseToolFilter(new URL("http://h/?readonly"), {}, {})).toEqual({ filter: undefined });
    expect(parseToolFilter(new URL("http://h/?readonly"), {}, { EZSTAT_MCP_TOOL_FILTER: "on" })).toEqual({ filter: { readonly: true, tools: undefined } });
    expect(parseToolFilter(new URL("http://h/?tools="), {}, { EZSTAT_MCP_TOOL_FILTER: "on" })).toHaveProperty("error");
  });
  it("TOOL_READ_ONLY matches the read tools", () => {
    expect(Object.entries(TOOL_READ_ONLY).filter(([, v]) => v).map(([k]) => k).sort()).toEqual([...READ_TOOLS].sort());
  });
});

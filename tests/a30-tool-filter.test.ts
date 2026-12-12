/**
 * A30 (agent-first): per-connection least privilege. ?readonly=true drops every write tool;
 * ?tools=a,b keeps only the named tools; headers X-EzStat-MCP-Readonly / X-EzStat-MCP-Tools do
 * the same. Unknown names are refused with -32602, never silently ignored. No filter = today.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createHttpApp, parseToolFilter } from "../src/http.js";
import { toolAllowed, TOOL_NAMES } from "../src/server.js";

const READ_TOOLS = ["ask_ezstat", "read_stat", "list_stats", "list_alerts"];

describe("A30 tool filter over HTTP", () => {
  let app: http.Server;
  let port: number;
  beforeAll(async () => {
    app = createHttpApp();
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => app.close(() => r()));
  });

  async function list(query = "", headers: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const body = (await res.json()) as { result?: { tools: { name: string }[] }; error?: { code: number; message: string } };
    return { status: res.status, body, names: (body.result?.tools ?? []).map((t) => t.name).sort() };
  }

  it("no filter: all 7 tools (unchanged)", async () => {
    expect((await list()).names).toEqual([...TOOL_NAMES].sort());
  });
  it("?readonly=true: only read tools", async () => {
    expect((await list("?readonly=true")).names).toEqual([...READ_TOOLS].sort());
  });
  it("?tools=list_stats,read_stat: only those", async () => {
    expect((await list("?tools=list_stats,read_stat")).names).toEqual(["list_stats", "read_stat"]);
  });
  it("readonly and tools combine (a write tool named in tools is still dropped)", async () => {
    expect((await list("?readonly=1&tools=track_metric,list_stats")).names).toEqual(["list_stats"]);
  });
  it("headers work too", async () => {
    expect((await list("", { "x-ezstat-mcp-readonly": "true" })).names).toEqual([...READ_TOOLS].sort());
    expect((await list("", { "x-ezstat-mcp-tools": "track_metric" })).names).toEqual(["track_metric"]);
  });
  it("unknown tool name -> 400 / -32602 listing valid names", async () => {
    const r = await list("?tools=list_stats,drop_database");
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe(-32602);
    expect(r.body.error?.message).toMatch(/drop_database/);
    expect(r.body.error?.message).toMatch(/list_stats/);
  });
  it("bad readonly value -> 400", async () => {
    expect((await list("?readonly=maybe")).status).toBe(400);
  });
  it("a filtered-out write tool cannot be called directly", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/?readonly=true`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer x" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "track_metric", arguments: { stat: "a", count: 1 } } }),
    });
    const text = await res.text();
    expect(text).toMatch(/not found|Unknown tool|-32602/i);
  });
});

describe("A30 helpers", () => {
  it("toolAllowed", () => {
    expect(toolAllowed("x", { readOnlyHint: false }, undefined)).toBe(true);
    expect(toolAllowed("x", { readOnlyHint: false }, { readonly: true })).toBe(false);
    expect(toolAllowed("x", undefined, { readonly: true })).toBe(false);
    expect(toolAllowed("x", { readOnlyHint: true }, { tools: ["y"] })).toBe(false);
  });
  it("parseToolFilter: absent = undefined filter", () => {
    expect(parseToolFilter(new URL("http://h/"), {})).toEqual({ filter: undefined });
    expect(parseToolFilter(new URL("http://h/?readonly=false"), {})).toEqual({ filter: undefined });
    expect(parseToolFilter(new URL("http://h/?tools="), {})).toHaveProperty("error");
  });
});

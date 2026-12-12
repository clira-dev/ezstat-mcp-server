import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { EzStatClient, MCP_CLIENT_HEADER, MCP_CLIENT_VALUE } from "../src/ezstat-client.js";
import { makeMockFetch } from "./mock-fetch.js";

/**
 * 0.8.1: every outgoing call carries `X-EzStat-Client: mcp` (the API uses it to keep MCP
 * read-only on the Free plan), and the API's Free-plan refusal becomes a friendly tool error.
 */

const UUID = "11111111-1111-4111-8111-111111111111";
const REFUSAL = "MCP is read-only on the Free plan; upgrade for write access";

let mock: ReturnType<typeof makeMockFetch>["mock"];
let client: Client;

beforeEach(async () => {
  const { deps, mock: m } = makeMockFetch();
  mock = m;
  const ezClient = new EzStatClient(
    {
      apiKey: "test-ezkey",
      baseUrl: "https://api.ezstat.dev",
      timeoutMs: 5_000,
      ingestPath: "/api/ez",
      queryPath: "/api/v1/query",
      statsListPath: "/api/v1/stats",
    },
    deps,
  );
  const server = buildServer({ client: ezClient });
  client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
});

afterEach(async () => {
  await client.close();
});

async function callTool(name: string, args: Record<string, unknown>) {
  return (await client.callTool({ name, arguments: args })) as unknown as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
}

function headerOf(req: { headers: Record<string, string> } | null, name: string): string | undefined {
  if (!req) return undefined;
  const hit = Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return hit?.[1];
}

describe("X-EzStat-Client: mcp on every outgoing call", () => {
  it("the header constants are the wire contract the API reads", () => {
    expect(MCP_CLIENT_HEADER).toBe("X-EzStat-Client");
    expect(MCP_CLIENT_VALUE).toBe("mcp");
  });

  it("is sent by all seven tools, on POST, GET and DELETE", async () => {
    mock.configure({ json: { status: "ok", stats: [{ name: "page_views", type: "counter" }], alerts: [], data: [], answer: "x" } });
    await callTool("track_metric", { stat: "page_views" });
    await callTool("ask_ezstat", { query: "peak?" });
    await callTool("read_stat", { name: "page_views" });
    await callTool("list_stats", {});
    await callTool("list_alerts", {});
    mock.queue({ json: { stats: [{ name: "page_views", type: "counter" }] } });
    mock.queue({ json: { alert: { id: UUID } } });
    await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 5,
      webhook_url: "https://hooks.example.com/x",
    });
    mock.configure({ json: { status: "deleted" } });
    await callTool("delete_alert", { alert_id: UUID });

    const reqs = mock.record();
    expect(reqs.length).toBeGreaterThanOrEqual(8);
    for (const r of reqs) expect(headerOf(r, "X-EzStat-Client")).toBe("mcp");
    expect(new Set(reqs.map((r) => r.method))).toEqual(new Set(["GET", "POST", "DELETE"]));
  });

  it("keeps the existing headers (Authorization, Content-Type) alongside the marker", async () => {
    mock.configure({ json: { alerts: [] } });
    await callTool("list_alerts", {});
    const req = mock.lastRequest();
    expect(headerOf(req, "Authorization")).toBe("Bearer test-ezkey");
    // A13: the client also accepts RFC 9457 problem bodies.
    expect(headerOf(req, "Accept")).toBe("application/json, application/problem+json");
  });
});

describe("Free-plan refusal becomes a friendly tool error", () => {
  it("create_alert: API 403 {error} -> mcp_read_only with an upgrade pointer, no raw key", async () => {
    mock.queue({ json: { stats: [{ name: "page_views", type: "counter" }] } });
    mock.queue({ status: 403, json: { error: REFUSAL } });
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 5,
      webhook_url: "https://hooks.example.com/x",
    });
    expect(res.isError).toBe(true);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("code=mcp_read_only");
    expect(text).toContain("http=403");
    expect(text).toContain("Free plan, where MCP is read-only");
    expect(text).toContain("https://ezstat.dev/pricing");
    expect(text).not.toContain("test-ezkey");
  });

  it("delete_alert: API 403 {error} -> mcp_read_only", async () => {
    mock.configure({ status: 403, json: { error: REFUSAL } });
    const res = await callTool("delete_alert", { alert_id: UUID });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("code=mcp_read_only");
  });

  it("track_metric: default-wire 200 {status:error,msg} -> mcp_read_only", async () => {
    mock.configure({ status: 200, json: { status: "error", msg: REFUSAL } });
    const res = await callTool("track_metric", { stat: "page_views" });
    expect(res.isError).toBe(true);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("code=mcp_read_only");
    expect(text).toContain("Failed to track metric");
  });

  it("track_metric: strict-wire 403 {status:error,msg} (allowed status path is 200/429 only) -> mcp_read_only", async () => {
    mock.configure({ status: 403, json: { status: "error", msg: REFUSAL } });
    const res = await callTool("track_metric", { stat: "page_views" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("code=mcp_read_only");
  });

  it("any OTHER 403 keeps its existing mapping (unauthorized) - only the MCP refusal is special-cased", async () => {
    mock.configure({ status: 403, json: { error: "Alert limit reached (1/1). Upgrade your plan at /pricing" } });
    const res = await callTool("delete_alert", { alert_id: UUID });
    expect(res.isError).toBe(true);
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("code=unauthorized");
    expect(text).not.toContain("mcp_read_only");
  });

  it("an ordinary error body that merely mentions MCP in another sentence is not mistaken for the refusal", async () => {
    mock.configure({ status: 200, json: { status: "error", msg: "MCP quota check failed, please retry" } });
    const res = await callTool("track_metric", { stat: "page_views" });
    expect(res.content[0]?.text).toContain("code=api_error");
  });
});

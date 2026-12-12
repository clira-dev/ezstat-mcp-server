import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { buildServer, FREE_READ_NOTE, FREE_WRITE_NOTE } from "../src/server.js";
import { EzStatClient } from "../src/ezstat-client.js";
import { makeMockFetch } from "./mock-fetch.js";

/**
 * 0.8.1 maturity: tool titles + annotations, outputSchema + structuredContent, resources, prompts,
 * Free read-only wording, and the protocol version negotiated with the latest SDK.
 */

const UUID = "11111111-1111-4111-8111-111111111111";
const STATS = { stats: [{ id: "s1", name: "page_views", type: "counter", description: "views", last_updated: "2026-12-11T00:00:00Z" }] };
const READ = { name: "page_views", type: "counter", data: [{ t: 1765400000, v: 3 }, { t: 1765403600, v: 5 }], summary: { count: 2, min: 3, max: 5, avg: 4, sum: 8, truncated: false } };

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

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };
const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as unknown as ToolResult;

const READ_TOOLS = ["ask_ezstat", "read_stat", "list_stats", "list_alerts"];
const WRITE_TOOLS = ["track_metric", "create_alert", "delete_alert"];

describe("protocol version", () => {
  it("negotiates the latest MCP protocol version the SDK supports (2025-11-25)", () => {
    expect(LATEST_PROTOCOL_VERSION).toBe("2025-11-25");
  });
});

describe("tool titles and annotations", () => {
  it("every tool has a title and all four annotation hints", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.annotations, t.name).toBeDefined();
      for (const h of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        expect(typeof t.annotations?.[h], `${t.name}.${h}`).toBe("boolean");
      }
      expect(t.annotations?.title, t.name).toBe(t.title);
    }
  });

  it("read tools are read-only; write tools are not; only delete_alert is destructive", async () => {
    const { tools } = await client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    for (const n of READ_TOOLS) {
      expect(by[n]!.readOnlyHint, n).toBe(true);
      expect(by[n]!.destructiveHint, n).toBe(false);
      expect(by[n]!.idempotentHint, n).toBe(true);
    }
    for (const n of WRITE_TOOLS) expect(by[n]!.readOnlyHint, n).toBe(false);
    expect(by.delete_alert!.destructiveHint).toBe(true);
    expect(by.track_metric!.destructiveHint).toBe(false);
    expect(by.create_alert!.destructiveHint).toBe(false);
    expect(by.track_metric!.idempotentHint).toBe(false);
    expect(by.create_alert!.idempotentHint).toBe(false);
    expect(by.delete_alert!.idempotentHint).toBe(true);
  });
});

describe("Plan wording (MCP is on every plan)", () => {
  it("tool descriptions say MCP is available on every plan, within plan limits", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      if (WRITE_TOOLS.includes(t.name)) expect(t.description, t.name).toContain(FREE_WRITE_NOTE);
      if (READ_TOOLS.includes(t.name)) expect(t.description, t.name).toContain(FREE_READ_NOTE);
    }
    expect(FREE_WRITE_NOTE).toMatch(/every plan/);
    expect(FREE_WRITE_NOTE).not.toMatch(/read-only|refused|Free/i);
  });

  it("server instructions say MCP is on every plan and make no Free read-only claim", () => {
    expect(client.getInstructions()).toMatch(/MCP is on every plan, within plan limits/);
    expect(client.getInstructions()).not.toMatch(/read-only/i);
  });
});

describe("outputSchema and structuredContent", () => {
  it("every tool declares an outputSchema", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.outputSchema, t.name).toBeDefined();
      expect((t.outputSchema as { type?: string }).type, t.name).toBe("object");
    }
  });

  it("track_metric returns structuredContent", async () => {
    mock.configure({ json: { status: 200, msg: "ok" } });
    const r = await call("track_metric", { stat: "page_views", count: 2 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ ok: true, stat: "page_views", kind: "counter", count: 2 });
    expect(r.content[0]?.text).toContain("Recorded counter");
  });

  it("ask_ezstat returns structuredContent", async () => {
    mock.configure({ json: { answer: "Peak was 42.", intent: "peak", data: [{ stat: "page_views" }], llm_used: true } });
    const r = await call("ask_ezstat", { query: "peak?" });
    expect(r.structuredContent).toMatchObject({ answer: "Peak was 42.", intent: "peak", llm_used: true });
    expect((r.structuredContent?.data as unknown[]).length).toBe(1);
  });

  it("read_stat returns structuredContent with points and summary", async () => {
    mock.configure({ json: READ });
    const r = await call("read_stat", { name: "page_views" });
    expect(r.structuredContent).toMatchObject({ name: "page_views", type: "counter", points_returned: 2 });
    expect(r.structuredContent?.summary).toMatchObject({ max: 5 });
  });

  it("list_stats returns structuredContent", async () => {
    mock.configure({ json: STATS });
    const r = await call("list_stats", {});
    expect(r.structuredContent).toMatchObject({ count: 1, type_filter: null });
    expect((r.structuredContent?.stats as Array<{ name: string }>)[0]?.name).toBe("page_views");
  });

  it("list_stats with no stats still returns structuredContent", async () => {
    mock.configure({ json: { stats: [] } });
    const r = await call("list_stats", {});
    expect(r.structuredContent).toEqual({ count: 0, type_filter: null, stats: [] });
  });

  it("create_alert, list_alerts and delete_alert return structuredContent", async () => {
    mock.queue({ json: STATS });
    mock.queue({ json: { alert: { id: UUID, stat_name: "page_views", condition_type: "above", threshold: 5 } } });
    const c = await call("create_alert", { stat: "page_views", condition_type: "above", threshold: 5, webhook_url: "https://hooks.example.com/x" });
    expect(c.isError).toBeFalsy();
    expect(c.structuredContent).toMatchObject({ stat: "page_views", condition_type: "above", threshold: 5 });
    expect((c.structuredContent?.alert as { id: string }).id).toBe(UUID);

    mock.configure({ json: { alerts: [{ id: UUID, stat_name: "page_views", enabled: true }] } });
    const l = await call("list_alerts");
    expect(l.structuredContent).toMatchObject({ count: 1 });

    mock.configure({ json: { status: "deleted" } });
    const d = await call("delete_alert", { alert_id: UUID });
    expect(d.structuredContent).toEqual({ alert_id: UUID, deleted: true });
  });

  it("errors carry no structuredContent and keep isError", async () => {
    mock.configure({ json: { status: "error", msg: "invalid ezkey" }, status: 401 });
    const r = await call("track_metric", { stat: "page_views" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
  });
});

describe("resources", () => {
  it("lists ezstat://stats and the per-stat template entries", async () => {
    mock.configure({ json: STATS });
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("ezstat://stats");
    expect(uris).toContain("ezstat://stats/page_views");
  });

  it("advertises the ezstat://stats/{name} template", async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("ezstat://stats/{name}");
  });

  it("reads the stat list as JSON", async () => {
    mock.configure({ json: STATS });
    const r = await client.readResource({ uri: "ezstat://stats" });
    const c = r.contents[0] as { mimeType?: string; text: string };
    expect(c.mimeType).toBe("application/json");
    expect(JSON.parse(c.text)).toMatchObject({ count: 1, stats: [{ name: "page_views", type: "counter" }] });
  });

  it("reads one stat's recent values as JSON", async () => {
    mock.configure({ json: READ });
    const r = await client.readResource({ uri: "ezstat://stats/page_views" });
    const body = JSON.parse((r.contents[0] as { text: string }).text);
    expect(body).toMatchObject({ name: "page_views", points_returned: 2 });
    expect(mock.lastRequest()?.url).toContain("/api/v1/stats/page_views");
  });

  it("refuses an invalid stat name in the resource URI", async () => {
    await expect(client.readResource({ uri: "ezstat://stats/bad%20name%21" })).rejects.toThrow(/Invalid stat name/);
  });
});

describe("prompts", () => {
  it("lists chart_metric, set_alert and analyze_metrics", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["analyze_metrics", "chart_metric", "set_alert"]);
    for (const p of prompts) expect(p.title, p.name).toBeTruthy();
  });

  it("chart_metric names the stat and read_stat", async () => {
    const p = await client.getPrompt({ name: "chart_metric", arguments: { stat: "page_views", window: "last 7 days" } });
    const text = (p.messages[0]?.content as { text: string }).text;
    expect(text).toContain("page_views");
    expect(text).toContain("last 7 days");
    expect(text).toContain("read_stat");
  });

  it("set_alert tells the agent to relay an error message", async () => {
    const p = await client.getPrompt({ name: "set_alert", arguments: { stat: "page_views" } });
    const text = (p.messages[0]?.content as { text: string }).text;
    expect(text).toContain("create_alert");
    expect(text).toContain("show me the message");
    expect(text).not.toMatch(/read-only/i);
  });

  it("analyze_metrics starts from list_stats", async () => {
    const p = await client.getPrompt({ name: "analyze_metrics", arguments: {} });
    expect((p.messages[0]?.content as { text: string }).text).toContain("list_stats");
  });
});

describe("MUST fix: realistic alert rows in structuredContent", () => {
  const FULL = {
    id: UUID,
    stat_id: null,
    stat_name: "page_views",
    condition_type: "above",
    threshold: null,
    channel: "webhook",
    enabled: true,
    last_triggered_at: null,
    window_minutes: 15,
    cooldown_minutes: 60,
    consecutive_required: 1,
    channel_config: { webhook_url: "https://hooks.example.com/x" },
    created_at: "2026-12-11T00:00:00Z",
  };
  it("list_alerts maps full rows with nulls and extra keys to the declared fields", async () => {
    mock.configure({ json: { alerts: [FULL] } });
    const r = await call("list_alerts");
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({
      count: 1,
      alerts: [{
        id: UUID, stat_id: null, stat_name: "page_views", condition_type: "above", threshold: null,
        channel: "webhook", enabled: true, last_triggered_at: null,
      }],
    });
  });

  it("create_alert maps a full created row with extra keys", async () => {
    mock.queue({ json: STATS });
    mock.queue({ json: { alert: FULL } });
    const r = await call("create_alert", { stat: "page_views", condition_type: "above", threshold: 5, webhook_url: "https://hooks.example.com/x" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent?.alert).toEqual({
      id: UUID, stat_id: null, stat_name: "page_views", condition_type: "above", threshold: null,
      channel: "webhook", enabled: true, last_triggered_at: null,
    });
  });

  it("list_stats without id/description/last_updated still validates", async () => {
    mock.configure({ json: { stats: [{ name: "page_views", type: "counter" }] } });
    const r = await call("list_stats", {});
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent?.stats as Array<{ id: null }>)[0]?.id).toBeNull();
  });
});

describe("resources/list without a usable key", () => {
  it("still lists the static resource when the stat list call fails", async () => {
    mock.configure({ json: { error: "unauthorized" }, status: 401 });
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain("ezstat://stats");
  });
});

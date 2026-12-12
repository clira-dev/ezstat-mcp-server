import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, downsample, MAX_STRUCTURED_POINTS } from "../src/server.js";
import { CHART_WIDGET_URI, MCP_APP_MIME, chartWidgetHtml } from "../src/apps/ui.js";
import { clientFor, makeFakeEzStat } from "./fake-ezstat.js";

const READ_ONLY = ["ask_ezstat", "read_stat", "list_stats", "list_alerts", "show_stat_chart", "get_profile"];
const WRITE = ["track_metric", "create_alert", "delete_alert"];

let client: Client;

async function connect(withApps = true): Promise<void> {
  const fake = makeFakeEzStat(new Set(["tok"]));
  const server = buildServer({
    client: clientFor("tok", fake),
    apps: withApps
      ? {
          scopes: { read: "ezstat.read", write: "ezstat.write" },
          ui: { domain: "https://mcp.ezstat.test" },
          getProfile: async () => ({ id: "acct_1", nickname: "demo" }),
        }
      : undefined,
  });
  client = new Client({ name: "apps-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
}

afterEach(async () => {
  await client.close();
});

describe("tool descriptors (ChatGPT / Codex directory requirements)", () => {
  beforeEach(async () => connect(true));

  it("lists the 7 core tools plus get_profile and show_stat_chart", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_ONLY, ...WRITE].sort());
  });

  it("every tool sets explicit readOnlyHint, destructiveHint and openWorldHint booleans", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.destructiveHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.openWorldHint, t.name).toBe("boolean");
    }
  });

  it("read-only tools are read-only and non-destructive; write tools are not read-only", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      if (READ_ONLY.includes(t.name)) {
        expect(t.annotations?.readOnlyHint, t.name).toBe(true);
        expect(t.annotations?.destructiveHint, t.name).toBe(false);
      } else {
        expect(t.annotations?.readOnlyHint, t.name).toBe(false);
      }
    }
  });

  it("only delete_alert is destructive; only create_alert is open-world (arbitrary webhook target)", async () => {
    const { tools } = await client.listTools();
    expect(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name)).toEqual(["delete_alert"]);
    expect(tools.filter((t) => t.annotations?.openWorldHint).map((t) => t.name)).toEqual(["create_alert"]);
  });

  it("every tool has a title, a description, an object outputSchema and unique plain names", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect((t.description ?? "").length, t.name).toBeGreaterThan(40);
      expect(t.outputSchema?.type, t.name).toBe("object");
      expect(t.name, t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(/\b(best|official|pick_me|mcp)\b/i.test(t.name + " " + (t.description ?? "")), t.name).toBe(false);
    }
  });

  it("declares per-tool OAuth scopes and status strings within the 64 character limit", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      const meta = t._meta as Record<string, unknown>;
      const expected = WRITE.includes(t.name) ? "ezstat.write" : "ezstat.read";
      expect(meta.securitySchemes, t.name).toEqual([{ type: "oauth2", scopes: [expected] }]);
      for (const k of ["openai/toolInvocation/invoking", "openai/toolInvocation/invoked"]) {
        const v = meta[k];
        if (t.name === "get_profile") continue;
        expect(typeof v, t.name + " " + k).toBe("string");
        expect((v as string).length, t.name + " " + k).toBeLessThanOrEqual(64);
      }
    }
  });

  it("only show_stat_chart links a UI template; get_profile is marked as the profile tool", async () => {
    const { tools } = await client.listTools();
    const withUi = tools.filter((t) => (t._meta as { ui?: unknown } | undefined)?.ui);
    expect(withUi.map((t) => t.name)).toEqual(["show_stat_chart"]);
    const meta = withUi[0]?._meta as Record<string, unknown>;
    expect(meta.ui).toEqual({ resourceUri: CHART_WIDGET_URI });
    expect(meta["openai/outputTemplate"]).toBe(CHART_WIDGET_URI);
    const profile = tools.find((t) => t.name === "get_profile");
    expect((profile?._meta as Record<string, unknown>)["openai/profile"]).toBe(true);
    expect(profile?.inputSchema.properties).toEqual({});
  });

  it("the plain (stdio) build keeps the 7 tools and adds no OAuth metadata or UI", async () => {
    await client.close();
    await connect(false);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    for (const t of tools) {
      expect((t._meta as Record<string, unknown> | undefined)?.securitySchemes, t.name).toBeUndefined();
      expect(typeof t.annotations?.readOnlyHint).toBe("boolean");
    }
    // No UI resource (the plain build keeps 0.8.1's own resources; only apps mode adds the widget).
    const { resources } = await client.listResources();
    expect(resources.some((r) => r.uri.startsWith("ui://"))).toBe(false);
    for (const t of tools) expect((t._meta as Record<string, unknown> | undefined)?.["openai/toolInvocation/invoking"], t.name).toBeUndefined();
  });
});

describe("structuredContent matches the declared outputSchema", () => {
  beforeEach(async () => connect(true));

  it("round-trips every tool (the SDK validates structuredContent against outputSchema)", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_stats", {}],
      ["read_stat", { name: "page_views" }],
      ["ask_ezstat", { query: "peak yesterday?" }],
      ["track_metric", { stat: "page_views" }],
      ["track_metric", { stat: "api.latency_ms", value: 12.5 }],
      ["show_stat_chart", { name: "api.latency_ms" }],
      ["get_profile", {}],
      ["create_alert", { stat: "page_views", condition_type: "above", threshold: 10, webhook_url: "https://hooks.example.test/x" }],
      ["list_alerts", {}],
      ["delete_alert", { alert_id: "al_1" }],
    ];
    for (const [name, args] of calls) {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> };
      expect(r.isError, name + ": " + JSON.stringify(r.content)).toBeFalsy();
      expect(r.structuredContent, name).toBeTruthy();
      expect(r.content[0]?.text.length, name).toBeGreaterThan(0);
    }
  });

  it("track_metric reports kind and recorded amount", async () => {
    const c = (await client.callTool({ name: "track_metric", arguments: { stat: "page_views", count: 3 } })) as unknown as { structuredContent: unknown };
    expect(c.structuredContent).toMatchObject({ stat: "page_views", kind: "counter" });
    const v = (await client.callTool({ name: "track_metric", arguments: { stat: "api.latency_ms", value: 12.5 } })) as unknown as { structuredContent: unknown };
    expect(v.structuredContent).toMatchObject({ stat: "api.latency_ms", kind: "value" });
  });

  it("show_stat_chart returns the series, summary and counts", async () => {
    const r = (await client.callTool({ name: "show_stat_chart", arguments: { name: "api.latency_ms" } })) as unknown as { structuredContent: { points: unknown[]; point_count: number; downsampled: boolean; summary: { count: number } } };
    expect(r.structuredContent.points).toHaveLength(48);
    expect(r.structuredContent.point_count).toBe(48);
    expect(r.structuredContent.downsampled).toBe(false);
    expect(r.structuredContent.summary.count).toBe(48);
  });

  it("caps structured points and keeps the first and last", async () => {
    const r = (await client.callTool({ name: "show_stat_chart", arguments: { name: "big" } })) as unknown as { structuredContent: { points: Array<{ t: number }>; point_count: number; downsampled: boolean } };
    expect(r.structuredContent.point_count).toBe(5000);
    expect(r.structuredContent.points).toHaveLength(MAX_STRUCTURED_POINTS);
    expect(r.structuredContent.downsampled).toBe(true);
    const ts = r.structuredContent.points.map((p) => p.t);
    expect(ts[0]).toBe(1_800_000_000 - 4999 * 3600);
    expect(ts[ts.length - 1]).toBe(1_800_000_000);
  });

  it("errors stay in-band tool errors without structuredContent", async () => {
    const r = (await client.callTool({ name: "read_stat", arguments: { name: "missing" } })) as { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> };
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(r.content[0]?.text).toContain("could not be read");
    const bad = (await client.callTool({ name: "track_metric", arguments: { stat: "bad name!" } })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });

  it("get_profile returns a stable opaque id that satisfies the profile schema", async () => {
    const r = (await client.callTool({ name: "get_profile", arguments: {} })) as unknown as { structuredContent: { id: string; nickname?: string } };
    expect(r.structuredContent).toEqual({ id: "acct_1", nickname: "demo" });
  });
});

describe("chart UI resource", () => {
  beforeEach(async () => connect(true));

  it("is served with the MCP Apps mime type, CSP and domain metadata", async () => {
    const list = await client.listResources();
    const widget = list.resources.find((r) => r.uri === CHART_WIDGET_URI);
    expect(widget?.mimeType).toBe(MCP_APP_MIME);
    const read = await client.readResource({ uri: CHART_WIDGET_URI });
    const c = read.contents[0] as unknown as { mimeType?: string; text: string; _meta: { ui: Record<string, unknown> } & Record<string, unknown> };
    expect(c.mimeType).toBe(MCP_APP_MIME);
    expect(c.text.startsWith("<!doctype html>")).toBe(true);
    expect(c._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    expect(c._meta.ui.domain).toBe("https://mcp.ezstat.test");
    expect(c._meta["openai/widgetDomain"]).toBe("https://mcp.ezstat.test");
    expect(c._meta["openai/ui"]).toEqual({ availableDisplayModes: ["inline"] });
  });

  it("the component is self-contained: no network, no external assets, no eval", () => {
    const html = chartWidgetHtml();
    for (const banned of ["fetch(", "XMLHttpRequest", "WebSocket", "eval(", "new Function", "importScripts", "<link", "<img", "src=\"http", "@import"]) {
      expect(html.includes(banned), banned).toBe(false);
    }
    const urls = html.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    expect(urls.every((u) => u === "http://www.w3.org/2000/svg")).toBe(true);
    expect(html).toContain("ui/initialize");
    expect(html).toContain("ui/notifications/tool-result");
  });
});

describe("downsample", () => {
  it("returns the input when under the cap", () => {
    const rows = [1, 2, 3];
    expect(downsample(rows, 5)).toEqual({ rows, downsampled: false });
  });
  it("keeps endpoints and the requested size", () => {
    const rows = Array.from({ length: 101 }, (_, i) => i);
    const out = downsample(rows, 11);
    expect(out.downsampled).toBe(true);
    expect(out.rows).toHaveLength(11);
    expect(out.rows[0]).toBe(0);
    expect(out.rows[10]).toBe(100);
  });
});

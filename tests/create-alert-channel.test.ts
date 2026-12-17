import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { EzStatClient } from "../src/ezstat-client.js";
import { makeMockFetch } from "./mock-fetch.js";

/**
 * 0.8.2: create_alert supports channel "email" | "webhook".
 * Default: webhook when webhook_url is given (0.8.1 callers unchanged), otherwise email,
 * so a Free account can create its 1 email alert. Email alerts carry no channel_config
 * (POST /api/v1/alerts contract).
 */

let mock: ReturnType<typeof makeMockFetch>["mock"];
let client: Client;

async function callTool(name: string, args: Record<string, unknown>) {
  return (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
}

function alertPosts() {
  return mock.record().filter((r) => r.url.endsWith("/api/v1/alerts") && r.method === "POST");
}

function queueStatAndAlert(id: string) {
  mock.queue({ json: { stats: [{ id: "s1", name: "page_views", type: "counter", description: null }] } });
  mock.queue({ json: { alert: { id, stat_name: "page_views", channel: "email" } } });
}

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

describe("create_alert channel", () => {
  it("no channel and no webhook_url -> email alert with no channel_config (Free's 1 email alert)", async () => {
    queueStatAndAlert("al_e1");
    const res = await callTool("create_alert", { stat: "page_views", condition_type: "above", threshold: 100 });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toContain("Alert created (id al_e1)");
    expect(res.content[0]?.text).toContain("-> email");
    const posts = alertPosts();
    expect(posts).toHaveLength(1);
    const body = JSON.parse(posts[0]!.body ?? "{}");
    expect(body).toEqual({ stat_name: "page_views", condition_type: "above", threshold: 100, channel: "email" });
  });

  it("explicit channel email -> email alert, optional fields forwarded", async () => {
    queueStatAndAlert("al_e2");
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "below",
      threshold: 5,
      channel: "email",
      cooldown_minutes: 30,
    });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(alertPosts()[0]!.body ?? "{}");
    expect(body.channel).toBe("email");
    expect(Object.prototype.hasOwnProperty.call(body, "channel_config")).toBe(false);
    expect(body.cooldown_minutes).toBe(30);
  });

  it("webhook_url without channel -> webhook (0.8.1 behaviour unchanged)", async () => {
    queueStatAndAlert("al_w1");
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 100,
      webhook_url: "https://hooks.example.com/x",
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toContain("-> webhook");
    const body = JSON.parse(alertPosts()[0]!.body ?? "{}");
    expect(body.channel).toBe("webhook");
    expect(body.channel_config).toEqual({ webhook_url: "https://hooks.example.com/x" });
  });

  it("explicit channel webhook with webhook_url -> webhook", async () => {
    queueStatAndAlert("al_w2");
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 100,
      channel: "webhook",
      webhook_url: "https://hooks.example.com/x",
    });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(alertPosts()[0]!.body ?? "{}").channel).toBe("webhook");
  });

  it("channel webhook without webhook_url -> tool error, no API call", async () => {
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 100,
      channel: "webhook",
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("needs a webhook_url");
    expect(mock.record()).toHaveLength(0);
  });

  it("channel email with a webhook_url -> tool error, no API call", async () => {
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 100,
      channel: "email",
      webhook_url: "https://hooks.example.com/x",
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("takes no webhook_url");
    expect(mock.record()).toHaveLength(0);
  });

  it("an unsupported channel (slack) is rejected by the input schema", async () => {
    const res = await callTool("create_alert", {
      stat: "page_views",
      condition_type: "above",
      threshold: 100,
      channel: "slack",
      webhook_url: "https://hooks.example.com/x",
    }).catch((e: unknown) => ({ isError: true, content: [{ type: "text", text: String(e) }] }));
    expect(res.isError).toBe(true);
    expect(mock.record()).toHaveLength(0);
  });

  it("tool schema lists channel email|webhook and webhook_url is no longer required", async () => {
    const tools = await client.listTools();
    const t = tools.tools.find((x) => x.name === "create_alert")!;
    const schema = t.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }>; required?: string[] };
    expect(schema.properties.channel?.enum).toEqual(["email", "webhook"]);
    expect(schema.required ?? []).not.toContain("webhook_url");
    expect(schema.required ?? []).not.toContain("channel");
    expect(JSON.stringify(t)).not.toMatch(/coming soon/i);
  });
});

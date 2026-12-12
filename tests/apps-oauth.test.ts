import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationFull, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createHttpApp } from "../src/http.js";
import { loadAppsConfig, type AppsAuthConfig } from "../src/apps/auth.js";
import { MockAuthServer } from "./mock-oauth.js";
import { clientFor, makeFakeEzStat, type SeenRequest } from "./fake-ezstat.js";

const API_KEY = "legacy-api-key-for-tests";

let as: MockAuthServer;
let app: http.Server;
let base: string;
let cfg: AppsAuthConfig;
let seen: SeenRequest[];
let valid: Set<string>;

async function startApp(extraEnv: Record<string, string> = {}): Promise<void> {
  // Bind first to learn the port, then configure the resource identifier = that origin.
  const listener = createHttpApp({ apps: null });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((r) => listener.close(() => r()));
  base = "http://127.0.0.1:" + port;
  as = new MockAuthServer({ resource: base });
  await as.start();
  cfg = loadAppsConfig({
    EZSTAT_MCP_PUBLIC_URL: base,
    EZSTAT_OAUTH_ISSUER: as.issuer,
    EZSTAT_OAUTH_INTROSPECTION_URL: as.issuer + "/oauth/introspect",
    EZSTAT_OAUTH_INTROSPECTION_CLIENT_ID: as.introspectionUser,
    EZSTAT_OAUTH_INTROSPECTION_CLIENT_SECRET: as.introspectionSecret,
    OPENAI_APPS_CHALLENGE_TOKEN: "challenge-token-123",
    EZSTAT_OAUTH_CACHE_TTL_MS: "0",
    ...extraEnv,
  } as NodeJS.ProcessEnv) as AppsAuthConfig;
  valid = new Set([API_KEY]);
  const fake = makeFakeEzStat({ has: (c: string) => valid.has(c) || c.startsWith("ezo_") } as unknown as ReadonlySet<string>);
  seen = fake.seen;
  app = createHttpApp({ apps: cfg, makeClient: (credential) => clientFor(credential, fake) });
  await new Promise<void>((r) => app.listen(port, "127.0.0.1", r));
}

async function stopApp(): Promise<void> {
  await new Promise<void>((r) => app.close(() => r()));
  await as.stop();
}

async function rpc(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Headers; json: any }> {
  const res = await fetch(base + "/", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

const call = (name: string, args: Record<string, unknown> = {}, id = 7) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("apps mode: discovery and metadata", () => {
  beforeAll(() => startApp());
  afterAll(stopApp);

  it("serves RFC 9728 protected resource metadata (root and path-suffixed)", async () => {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await fetch(base + p);
      expect(res.status).toBe(200);
      const doc = await res.json();
      expect(doc.resource).toBe(base);
      expect(doc.authorization_servers).toEqual([as.issuer]);
      expect(doc.scopes_supported).toEqual(["ezstat.read", "ezstat.write"]);
      expect(doc.resource_policy_uri).toBe("https://ezstat.dev/privacy");
      expect(doc.resource_tos_uri).toBe("https://ezstat.dev/terms");
    }
  });

  it("the authorization server advertises S256, iss and registration (what ChatGPT requires)", async () => {
    const meta = await (await fetch(as.issuer + "/.well-known/oauth-authorization-server")).json();
    expect(meta.issuer).toBe(as.issuer);
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);
    expect(meta.registration_endpoint).toBeTruthy();
  });

  it("serves the domain-verification token as plain text", async () => {
    const res = await fetch(base + "/.well-known/openai-apps-challenge");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("challenge-token-123");
  });

  it("initialize and tools/list work without any credential", async () => {
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe("ezstat");
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      ["ask_ezstat", "create_alert", "delete_alert", "get_profile", "list_alerts", "list_stats", "read_stat", "show_stat_chart", "track_metric"],
    );
    const res = await rpc({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(res.json.result.resources.map((r: { uri: string }) => r.uri)).toContain("ui://widget/ezstat-chart-v1.html");
  });

  it("rejects non-JSON bodies and oversized bodies cleanly", async () => {
    const bad = await fetch(base + "/", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(bad.status).toBe(400);
    const huge = await fetch(base + "/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: "a".repeat(4_300_000) }) });
    expect(huge.status).toBe(413);
  });
});

describe("apps mode: authentication and scopes", () => {
  beforeAll(() => startApp());
  afterAll(stopApp);
  beforeEach(() => {
    seen.length = 0;
    as.down = false;
  });

  it("a tool call without a credential gets 401 and a resource_metadata challenge", async () => {
    const r = await rpc(call("list_stats"));
    expect(r.status).toBe(401);
    const h = r.headers.get("www-authenticate") ?? "";
    expect(h.startsWith("Bearer ")).toBe(true);
    expect(h).toContain("resource_metadata=\"" + base + "/.well-known/oauth-protected-resource\"");
    expect(h).toContain("scope=\"ezstat.read\"");
    expect(seen).toHaveLength(0);
  });

  it("a valid OAuth token runs tools and the token (not an API key) reaches the EzStat API", async () => {
    const token = as.issue();
    const r = await rpc(call("list_stats"), { authorization: "Bearer " + token });
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBeFalsy();
    expect(r.json.result.structuredContent.count).toBe(2);
    expect(seen.every((s) => s.credential === token)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("an introspected ezstat_api_key (EzStat's own AS) is the credential, never the token", async () => {
    const mapped = "ss_live_mappedgrantkey000000000000";
    valid.add(mapped);
    const token = as.issue({ apiKey: mapped });
    const r = await rpc(call("list_stats"), { authorization: "Bearer " + token });
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBeFalsy();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.credential === mapped)).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain(mapped);
  });

  it("get_profile returns the subject from introspection", async () => {
    const token = as.issue({ sub: "acct_42", username: "work" });
    const r = await rpc(call("get_profile"), { authorization: "Bearer " + token });
    expect(r.json.result.structuredContent).toEqual({ id: "acct_42", nickname: "work" });
  });

  it("an expired, inactive or wrong-audience token is rejected with invalid_token", async () => {
    const cases = [
      as.issue({ expInSec: -10 }),
      as.issue({ active: false }),
      as.issue({ aud: "https://someone-else.example" }),
      "ezo_never-issued",
    ];
    for (const token of cases) {
      const r = await rpc(call("list_stats"), { authorization: "Bearer " + token });
      expect(r.status, token).toBe(401);
      expect(r.headers.get("www-authenticate") ?? "").toContain("error=\"invalid_token\"");
    }
    expect(seen).toHaveLength(0);
  });

  it("discovery stays open even when the bearer is bad (so scans never hang on auth)", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { authorization: "Bearer ezo_bad" });
    expect(r.status).toBe(200);
    expect(r.json.result.tools.length).toBe(9);
  });

  it("a read-only token calling a write tool gets an insufficient_scope challenge as a tool result", async () => {
    const token = as.issue({ scope: "ezstat.read" });
    const r = await rpc(call("track_metric", { stat: "page_views" }), { authorization: "Bearer " + token });
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBe(true);
    const hdr = r.json.result._meta["mcp/www_authenticate"][0] as string;
    expect(hdr).toContain("error=\"insufficient_scope\"");
    expect(hdr).toContain("scope=\"ezstat.write\"");
    expect(seen).toHaveLength(0);
    // The same token can read.
    const ok = await rpc(call("read_stat", { name: "page_views" }), { authorization: "Bearer " + token });
    expect(ok.json.result.isError).toBeFalsy();
  });

  it("a read+write token can write", async () => {
    const token = as.issue({ scope: "ezstat.read ezstat.write" });
    const r = await rpc(call("track_metric", { stat: "page_views", count: 2 }), { authorization: "Bearer " + token });
    expect(r.json.result.structuredContent).toMatchObject({ stat: "page_views", kind: "counter" });
  });

  it("an unreachable introspection endpoint is a 503 (never a false 'invalid token')", async () => {
    as.down = true;
    const r = await rpc(call("list_stats"), { authorization: "Bearer " + as.issue() });
    expect(r.status).toBe(503);
    expect(r.headers.get("www-authenticate")).toBeNull();
  });

  it("legacy API keys keep working on the same endpoint with all scopes", async () => {
    const r = await rpc(call("track_metric", { stat: "page_views" }), { authorization: "Bearer " + API_KEY });
    expect(r.json.result.isError).toBeFalsy();
    const p = await rpc(call("get_profile"), { authorization: "Bearer " + API_KEY });
    expect(p.json.result.structuredContent.id).toMatch(/^key_[0-9a-f]{24}$/);
    expect(JSON.stringify(p.json)).not.toContain(API_KEY);
  });

  it("never echoes credentials in responses or errors", async () => {
    const token = as.issue({ active: false });
    const r = await rpc(call("list_stats"), { authorization: "Bearer " + token });
    expect(JSON.stringify(r.json) + (r.headers.get("www-authenticate") ?? "")).not.toContain(token);
  });
});

describe("apps mode: configuration variants", () => {
  it("EZSTAT_MCP_ALLOW_API_KEYS=false makes every bearer an OAuth token", async () => {
    await startApp({ EZSTAT_MCP_ALLOW_API_KEYS: "false" });
    try {
      const r = await rpc(call("list_stats"), { authorization: "Bearer " + API_KEY });
      expect(r.status).toBe(401);
    } finally {
      await stopApp();
    }
  });

  it("EZSTAT_MCP_AUTH_CHALLENGE=tool answers a missing credential with mcp/www_authenticate", async () => {
    await startApp({ EZSTAT_MCP_AUTH_CHALLENGE: "tool" });
    try {
      const r = await rpc(call("list_stats"));
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(r.json.result._meta["mcp/www_authenticate"][0]).toContain("resource_metadata=");
      expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
    } finally {
      await stopApp();
    }
  });

  it("EZSTAT_MCP_ALLOWED_HOSTS rejects other Host headers with 421", async () => {
    await startApp({ EZSTAT_MCP_ALLOWED_HOSTS: "mcp.ezstat.test" });
    try {
      const res = await fetch(base + "/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(421);
    } finally {
      await stopApp();
    }
  });

  it("refuses to start in apps mode without an issuer and introspection URL, or with a plain-http public URL", () => {
    expect(() => loadAppsConfig({ EZSTAT_MCP_PUBLIC_URL: "https://mcp.ezstat.test" } as NodeJS.ProcessEnv)).toThrow(/ISSUER/);
    expect(() =>
      loadAppsConfig({ EZSTAT_MCP_PUBLIC_URL: "http://mcp.ezstat.test", EZSTAT_OAUTH_ISSUER: "https://a", EZSTAT_OAUTH_INTROSPECTION_URL: "https://a/i" } as NodeJS.ProcessEnv),
    ).toThrow(/https/);
    expect(loadAppsConfig({} as NodeJS.ProcessEnv)).toBeNull();
  });
});

/** An in-memory OAuth client provider: the same discovery + PKCE + DCR path ChatGPT performs. */
class TestProvider implements OAuthClientProvider {
  private info?: OAuthClientInformationFull;
  private tokensValue?: OAuthTokens;
  private verifier = "";
  authorizationUrl?: URL;
  readonly redirectUrl = "https://chatgpt.test/connector_platform_oauth_redirect";
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Test ChatGPT", redirect_uris: [this.redirectUrl], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: "ezstat.read ezstat.write" };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationFull) { this.info = i; }
  tokens() { return this.tokensValue; }
  saveTokens(t: OAuthTokens) { this.tokensValue = t; }
  redirectToAuthorization(u: URL) { this.authorizationUrl = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

describe("apps mode: full OAuth flow with the SDK's own client (discovery, DCR, PKCE S256, resource)", () => {
  beforeAll(() => startApp());
  afterAll(stopApp);

  it("401 -> protected-resource metadata -> DCR -> authorize+PKCE -> token -> tool call", async () => {
    const provider = new TestProvider();
    const mk = () => new StreamableHTTPClientTransport(new URL(base + "/"), { authProvider: provider });
    let transport = mk();
    const client = new Client({ name: "oauth-flow", version: "0.0.0" });
    await client.connect(transport); // initialize is open: no auth yet
    await expect(client.callTool({ name: "list_stats", arguments: {} })).rejects.toBeInstanceOf(UnauthorizedError);

    const url = provider.authorizationUrl;
    expect(url, "SDK should have started the authorization redirect").toBeTruthy();
    expect(url!.origin).toBe(as.issuer);
    expect(url!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url!.searchParams.get("resource")).toBe(base);
    // Visit the authorization endpoint like a browser would and read the redirect.
    const redirect = await fetch(url!, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    const target = new URL(redirect.headers.get("location") as string);
    expect(target.origin + target.pathname).toBe(provider.redirectUrl);
    expect(target.searchParams.get("iss")).toBe(as.issuer);
    await transport.finishAuth(target.searchParams.get("code") as string);

    transport = mk();
    const second = new Client({ name: "oauth-flow-2", version: "0.0.0" });
    await second.connect(transport);
    const stats = (await second.callTool({ name: "list_stats", arguments: {} })) as unknown as { structuredContent: { count: number }; isError?: boolean };
    expect(stats.isError).toBeFalsy();
    expect(stats.structuredContent.count).toBe(2);
    const token = provider.tokens()?.access_token as string;
    expect(token.startsWith("ezo_")).toBe(true);
    await second.close();
    await client.close();
  });

  it("PKCE: a wrong code_verifier is refused by the authorization server", async () => {
    const reg = await (await fetch(as.issuer + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://chatgpt.test/cb"] }) })).json();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://chatgpt.test/cb", code_challenge: challenge, code_challenge_method: "S256", resource: base, state: "s1", scope: "ezstat.read" });
    const redirect = await fetch(as.issuer + "/oauth/authorize?" + q.toString(), { redirect: "manual" });
    const code = new URL(redirect.headers.get("location") as string).searchParams.get("code") as string;
    const bad = await fetch(as.issuer + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "https://chatgpt.test/cb", code_verifier: "wrong-verifier", resource: base }).toString() });
    expect(bad.status).toBe(400);
  });
});

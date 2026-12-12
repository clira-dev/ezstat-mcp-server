/**
 * A small in-process OAuth 2.1 authorization server for tests and the local run script.
 * It implements what ChatGPT / Codex expect from an MCP authorization server: RFC 8414
 * metadata with S256 PKCE and RFC 9207 iss, dynamic client registration, authorization-code
 * flow with resource-parameter echo, refresh tokens and RFC 7662 introspection.
 *
 * TEST DOUBLE ONLY: it auto-approves every consent request for the user "mock-user".
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";

export interface MockToken {
  sub: string;
  scope: string;
  aud: string;
  exp: number;
  active: boolean;
  username?: string;
  apiKey?: string;
}

export interface MockAuthOptions {
  /** The MCP resource identifier the server will accept in the resource parameter. */
  resource: string;
  introspectionUser?: string;
  introspectionSecret?: string;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export class MockAuthServer {
  readonly tokens = new Map<string, MockToken>();
  readonly refresh = new Map<string, { sub: string; scope: string; clientId: string }>();
  private readonly codes = new Map<
    string,
    { clientId: string; redirectUri: string; challenge: string; scope: string; resource: string }
  >();
  private readonly clients = new Map<string, { redirectUris: string[] }>();
  private readonly server: http.Server;
  issuer = "";
  introspectionCalls = 0;
  down = false;
  readonly introspectionUser: string;
  readonly introspectionSecret: string;

  constructor(private readonly opts: MockAuthOptions) {
    this.introspectionUser = opts.introspectionUser ?? "mcp-resource-server";
    this.introspectionSecret = opts.introspectionSecret ?? "test-introspection-secret";
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end("error");
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.issuer = "http://127.0.0.1:" + (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Mint a token directly (tests that do not need the interactive flow). */
  issue(o: { sub?: string; scope?: string; aud?: string; expInSec?: number; active?: boolean; username?: string; apiKey?: string } = {}): string {
    const token = "ezo_" + b64url(randomBytes(18));
    this.tokens.set(token, {
      sub: o.sub ?? "acct_test_1",
      scope: o.scope ?? "ezstat.read ezstat.write",
      aud: o.aud ?? this.opts.resource,
      exp: Math.floor(Date.now() / 1000) + (o.expInSec ?? 3600),
      active: o.active ?? true,
      username: o.username ?? "demo-account",
      ...(o.apiKey ? { apiKey: o.apiKey } : {}),
    });
    return token;
  }

  private metadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: this.issuer + "/oauth/authorize",
      token_endpoint: this.issuer + "/oauth/token",
      registration_endpoint: this.issuer + "/oauth/register",
      introspection_endpoint: this.issuer + "/oauth/introspect",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["ezstat.read", "ezstat.write"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    };
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    if (req.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")) {
      return this.json(res, 200, this.metadata());
    }
    if (req.method === "POST" && url.pathname === "/oauth/register") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { redirect_uris?: string[] };
      const clientId = "client_" + b64url(randomBytes(9));
      this.clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
      return this.json(res, 201, {
        client_id: clientId,
        redirect_uris: body.redirect_uris ?? [],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const q = url.searchParams;
      const client = this.clients.get(q.get("client_id") ?? "");
      const redirectUri = q.get("redirect_uri") ?? "";
      if (!client || !client.redirectUris.includes(redirectUri)) return this.json(res, 400, { error: "invalid_request" });
      const target = new URL(redirectUri);
      const state = q.get("state");
      const fail = (error: string): void => {
        target.searchParams.set("error", error);
        if (state) target.searchParams.set("state", state);
        target.searchParams.set("iss", this.issuer);
        res.writeHead(302, { location: target.toString() }).end();
      };
      if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return fail("invalid_request");
      if (q.get("resource") !== this.opts.resource) return fail("invalid_target");
      const code = b64url(randomBytes(18));
      this.codes.set(code, {
        clientId: q.get("client_id") ?? "",
        redirectUri,
        challenge: q.get("code_challenge") ?? "",
        scope: q.get("scope") ?? "ezstat.read",
        resource: q.get("resource") ?? "",
      });
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      target.searchParams.set("iss", this.issuer);
      res.writeHead(302, { location: target.toString() }).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const f = await readForm(req);
      const grant = f.get("grant_type");
      if (grant === "authorization_code") {
        const entry = this.codes.get(f.get("code") ?? "");
        this.codes.delete(f.get("code") ?? "");
        if (!entry || entry.clientId !== f.get("client_id") || entry.redirectUri !== f.get("redirect_uri")) {
          return this.json(res, 400, { error: "invalid_grant" });
        }
        const verifier = f.get("code_verifier") ?? "";
        if (b64url(createHash("sha256").update(verifier).digest()) !== entry.challenge) {
          return this.json(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        }
        if ((f.get("resource") ?? entry.resource) !== this.opts.resource) return this.json(res, 400, { error: "invalid_target" });
        const access = this.issue({ scope: entry.scope });
        const refreshToken = "ezr_" + b64url(randomBytes(18));
        this.refresh.set(refreshToken, { sub: "acct_test_1", scope: entry.scope, clientId: entry.clientId });
        return this.json(res, 200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken, scope: entry.scope });
      }
      if (grant === "refresh_token") {
        const r = this.refresh.get(f.get("refresh_token") ?? "");
        if (!r) return this.json(res, 400, { error: "invalid_grant" });
        const access = this.issue({ scope: r.scope });
        return this.json(res, 200, { access_token: access, token_type: "Bearer", expires_in: 3600, scope: r.scope });
      }
      return this.json(res, 400, { error: "unsupported_grant_type" });
    }
    if (req.method === "POST" && url.pathname === "/oauth/introspect") {
      this.introspectionCalls++;
      if (this.down) return this.json(res, 503, { error: "temporarily_unavailable" });
      const expected = "Basic " + Buffer.from(this.introspectionUser + ":" + this.introspectionSecret).toString("base64");
      if (req.headers.authorization !== expected) return this.json(res, 401, { error: "invalid_client" });
      const f = await readForm(req);
      const t = this.tokens.get(f.get("token") ?? "");
      if (!t || !t.active) return this.json(res, 200, { active: false });
      return this.json(res, 200, {
        active: true,
        scope: t.scope,
        aud: t.aud,
        sub: t.sub,
        exp: t.exp,
        iss: this.issuer,
        username: t.username,
        token_type: "Bearer",
        ...(t.apiKey ? { ezstat_api_key: t.apiKey } : {}),
      });
    }
    res.writeHead(404).end("not found");
  }
}

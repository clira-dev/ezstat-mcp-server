#!/usr/bin/env node
/**
 * EzStat MCP server — streamable HTTP entry point (the hosted endpoint).
 *
 * Serves the SAME tools as the stdio entry (src/index.ts) over the MCP streamable-HTTP
 * transport, so agents can connect to https://mcp.ezstat.dev with zero install.
 *
 * Two credential modes share one endpoint:
 *   1. API key (default, unchanged): every request carries the caller's OWN key as
 *      "Authorization: Bearer <ezkey>". There is NO server-side EzStat key and this process
 *      never reads EZSTAT_API_KEY.
 *   2. Apps mode (ChatGPT / Codex plugin directory): switched on by EZSTAT_MCP_PUBLIC_URL.
 *      Adds OAuth 2.1 resource-server behaviour (protected-resource metadata, bearer-token
 *      introspection, per-tool scopes, WWW-Authenticate challenges), the get_profile tool,
 *      the show_stat_chart UI tool, the domain-verification file and Host-header allowlist.
 *      Legacy API keys keep working in this mode unless EZSTAT_MCP_ALLOW_API_KEYS=false.
 *
 * Auth policy — "optimistic introspection":
 *   - initialize, tools/list, resources/* are served WITHOUT a credential, so agents,
 *     registry inspectors and directory scanners can discover the tool surface.
 *   - every tool CALL requires a credential. Missing/invalid credentials produce a clean
 *     in-band tool error (API-key mode) or an OAuth challenge (apps mode).
 *
 * STATELESS: each POST builds a fresh McpServer + StreamableHTTPServerTransport
 * (sessionIdGenerator: undefined). No session state is held between requests.
 */

import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { EzStatConfigError, loadConfigForKey } from "./config.js";
import { EzStatClient } from "./ezstat-client.js";
import { buildServer } from "./server.js";
import {
  WRITE_TOOLS,
  TokenVerifier,
  hasScope,
  loadAppsConfig,
  protectedResourceMetadata,
  wwwAuthenticate,
  type AppsAuthConfig,
  type Principal,
} from "./apps/auth.js";

export const DEFAULT_HTTP_PORT = 8432;
export const DEFAULT_HTTP_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1_000_000;

/** Injectable seams so tests can swap in a mocked EzStat backend / authorization server. */
export interface HttpAppDeps {
  makeClient?: (apiKey: string) => EzStatClient;
  /** Apps mode configuration (defaults to loadAppsConfig(process.env)). null forces it off. */
  apps?: AppsAuthConfig | null;
  /** Fetch used for token introspection (tests). */
  introspectionFetch?: typeof fetch;
}

/**
 * A client whose every method rejects with a "send your key" error. Used when a
 * request arrives without Authorization: introspection (initialize/tools/list)
 * still works; tool calls fail with a clear, actionable in-band error.
 */
function makeKeylessClient(): EzStatClient {
  const err = new EzStatConfigError(
    "No EzStat credential on this request. Send your EzStat API key as " +
      "\"Authorization: Bearer <your ezkey>\" (get a key at https://ezstat.dev) or connect your EzStat account.",
  );
  const reject = (): Promise<never> => Promise.reject(err);
  return new Proxy({} as EzStatClient, { get: () => reject });
}

/** Extract the Bearer token from the Authorization header, or null. */
function bearerKey(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const key = match?.[1]?.trim();
  return key ? key : null;
}

function jsonRpcError(res: http.ServerResponse, status: number, code: number, message: string, id: unknown = null): void {
  res.writeHead(status, { "content-type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }),
  );
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class BodyTooLargeError extends Error {}

/**
 * Build the HTTP server (not yet listening) so tests can bind an ephemeral port.
 */
export function createHttpApp(deps: HttpAppDeps = {}): http.Server {
  const makeClient =
    deps.makeClient ?? ((apiKey: string): EzStatClient => new EzStatClient(loadConfigForKey(apiKey)));
  const apps = deps.apps === undefined ? loadAppsConfig() : deps.apps;
  const verifier = apps ? new TokenVerifier(apps, { fetch: deps.introspectionFetch }) : null;

  return http.createServer((req, res) => {
    void handleRequest(req, res, makeClient, apps, verifier).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      // Never echo headers/body here — the Authorization header must not leak.
      process.stderr.write("[ezstat-mcp-http] request error: " + message + "\n");
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error");
      } else {
        res.end();
      }
    });
  });
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown } & Record<string, unknown>;
}

function toolCallsOf(body: unknown): JsonRpcMessage[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter(
    (m): m is JsonRpcMessage => !!m && typeof m === "object" && (m as JsonRpcMessage).method === "tools/call",
  );
}

/** Answer a tool call with an in-band authentication challenge (ChatGPT linking UI). */
function sendToolChallenge(res: http.ServerResponse, id: unknown, header: string, text: string): void {
  res
    .writeHead(200, { "content-type": "application/json", "www-authenticate": header })
    .end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text }],
          _meta: { "mcp/www_authenticate": [header] },
        },
      }),
    );
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  makeClient: (apiKey: string) => EzStatClient,
  apps: AppsAuthConfig | null,
  verifier: TokenVerifier | null,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  // Health probe for systemd / monitoring — no auth, no MCP.
  if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ status: "ok", server: "ezstat-mcp", transport: "streamable-http" }),
    );
    return;
  }

  if (apps) {
    // DNS-rebinding protection: only answer for the configured public host names.
    if (apps.allowedHosts.length > 0) {
      const hostHeader = (req.headers.host ?? "").toLowerCase();
      const bare = hostHeader.replace(/:\d+$/, "");
      if (!apps.allowedHosts.includes(hostHeader) && !apps.allowedHosts.includes(bare)) {
        jsonRpcError(res, 421, -32000, "Misdirected request: unknown host.");
        return;
      }
    }
    if (req.method === "GET" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300" }).end(
        JSON.stringify(protectedResourceMetadata(apps)),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/openai-apps-challenge" && apps.domainChallengeToken) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(apps.domainChallengeToken);
      return;
    }
  }

  // Stateless deployment: no server-push SSE stream, no sessions to delete.
  if (req.method === "GET" || req.method === "DELETE") {
    res.setHeader("Allow", "POST");
    jsonRpcError(res, 405, -32000, "Method not allowed. POST MCP JSON-RPC messages to this endpoint.");
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    jsonRpcError(res, 405, -32000, "Method not allowed.");
    return;
  }

  const bearer = bearerKey(req);
  let parsedBody: unknown = undefined;
  let principal: Principal | null = null;

  if (apps && verifier) {
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        jsonRpcError(res, 413, -32600, "Request body too large.");
        return;
      }
      throw err;
    }
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      jsonRpcError(res, 400, -32700, "Parse error: body is not valid JSON.");
      return;
    }

    if (bearer) {
      if (verifier.isOAuthToken(bearer)) {
        const verified = await verifier.verify(bearer);
        if (verified.ok) {
          principal = verified.principal;
        } else if (verified.reason === "unavailable") {
          jsonRpcError(res, 503, -32000, "Authorization service unavailable. Retry shortly.");
          return;
        } else {
          const header = wwwAuthenticate(apps, { error: "invalid_token", scope: apps.scopes.read, description: "The access token is invalid or expired" });
          const calls = toolCallsOf(parsedBody);
          if (apps.challenge === "tool" && calls.length === 1) {
            sendToolChallenge(res, calls[0]?.id, header, "Your EzStat connection expired. Reconnect your EzStat account to continue.");
            return;
          }
          // Only tool calls need a valid credential; discovery stays open.
          if (calls.length > 0) {
            res.setHeader("WWW-Authenticate", header);
            jsonRpcError(res, 401, -32001, "Invalid or expired access token.");
            return;
          }
        }
      } else {
        principal = verifier.apiKeyPrincipal(bearer);
      }
    }

    const calls = toolCallsOf(parsedBody);
    if (calls.length > 0) {
      if (!principal) {
        const header = wwwAuthenticate(apps, { scope: apps.scopes.read });
        if (apps.challenge === "tool" && calls.length === 1) {
          sendToolChallenge(res, calls[0]?.id, header, "Connect your EzStat account to use this tool.");
          return;
        }
        res.setHeader("WWW-Authenticate", header);
        jsonRpcError(res, 401, -32001, "Authentication required. Connect your EzStat account.");
        return;
      }
      const needsWrite = calls.some((c) => typeof c.params?.name === "string" && WRITE_TOOLS.has(c.params.name));
      const need = needsWrite ? apps.scopes.write : apps.scopes.read;
      if (!hasScope(principal, need)) {
        const header = wwwAuthenticate(apps, { error: "insufficient_scope", scope: need, description: "This tool needs the " + need + " permission" });
        if (calls.length === 1) {
          sendToolChallenge(res, calls[0]?.id, header, "This tool needs the \"" + need + "\" permission. Reconnect your EzStat account and allow it.");
          return;
        }
        res.setHeader("WWW-Authenticate", header);
        jsonRpcError(res, 403, -32003, "Insufficient scope.");
        return;
      }
    }
  }

  // Per-request, per-tenant wiring: the caller's own credential (or the keyless stub).
  const credential = principal ? principal.token : bearer;
  let client: EzStatClient;
  try {
    client = credential ? makeClient(credential) : makeKeylessClient();
  } catch (err) {
    if (err instanceof EzStatConfigError) {
      client = makeKeylessClient();
    } else {
      throw err;
    }
  }

  const effective = principal;
  const server = buildServer({
    client,
    apps: apps
      ? {
          scopes: apps.scopes,
          ui: { domain: new URL(apps.resource).origin },
          getProfile: async () => {
            if (!effective) throw new EzStatConfigError("Connect your EzStat account first.");
            return { id: effective.id, name: effective.name, nickname: effective.nickname };
          },
        }
      : undefined,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless — no Mcp-Session-Id issued or required
    enableJsonResponse: true, // single JSON response per POST (SSE upgrade still spec-compliant)
  });

  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

async function main(): Promise<void> {
  const portRaw = (process.env.EZSTAT_MCP_HTTP_PORT ?? "").trim();
  const port = portRaw ? parseInt(portRaw, 10) || DEFAULT_HTTP_PORT : DEFAULT_HTTP_PORT;
  const host = (process.env.EZSTAT_MCP_HTTP_HOST ?? "").trim() || DEFAULT_HTTP_HOST;

  const app = createHttpApp();
  await new Promise<void>((resolve, reject) => {
    app.once("error", reject);
    app.listen(port, host, () => resolve());
  });
  const mode = process.env.EZSTAT_MCP_PUBLIC_URL ? "apps mode (OAuth + API keys)" : "API-key mode";
  process.stderr.write("[ezstat-mcp-http] listening on http://" + host + ":" + port + " (stateless streamable HTTP, " + mode + ")\n");

  const shutdown = (signal: NodeJS.Signals): void => {
    process.stderr.write("[ezstat-mcp-http] received " + signal + ", shutting down\n");
    app.close(() => process.exit(0));
    // Hard stop if in-flight requests refuse to drain.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write("[ezstat-mcp-http] fatal: " + message + "\n");
    process.exit(1);
  });
}

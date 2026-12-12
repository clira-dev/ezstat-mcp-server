#!/usr/bin/env node
/**
 * EzStat MCP server — streamable HTTP entry point (the hosted endpoint).
 *
 * Serves the SAME seven tools as the stdio entry (`src/index.ts`) over the MCP
 * streamable-HTTP transport, so agents can connect to https://mcp.ezstat.dev
 * with zero install — just their EzStat API key.
 *
 * MULTI-TENANT BY CONSTRUCTION: every request carries the caller's OWN key as
 * `Authorization: Bearer <ezkey>`. There is NO server-side EzStat key and this
 * process never reads EZSTAT_API_KEY — the env is consulted only for base-URL /
 * timeout / path overrides and the listen host/port.
 *
 * Auth policy — "optimistic introspection" (mirrors the stdio entry's
 * boot-without-key behavior):
 *   - `initialize` and `tools/list` are served WITHOUT a key, so agents and
 *     registry inspectors can discover the tool surface with zero setup.
 *   - A30: with EZSTAT_MCP_TOOL_FILTER=on, ?readonly / ?tools= (or X-EzStat-MCP-Readonly /
 *     X-EzStat-MCP-Tools) narrow the tools this connection sees. Off by default.
 *   - Apps mode (ChatGPT / Codex plugin directory): OFF unless EZSTAT_MCP_PUBLIC_URL is set (with
 *     an issuer and an introspection URL). Adds OAuth 2.1 resource-server behaviour (RFC 9728
 *     metadata, bearer-token introspection, per-tool scopes, WWW-Authenticate challenges), the
 *     get_profile tool, the show_stat_chart UI tool, the domain-verification file and a Host-header
 *     allowlist. Legacy API keys keep working unless EZSTAT_MCP_ALLOW_API_KEYS=false.
 *   - every tool CALL requires the per-request key. A13 (agent-first, 12 Dec 2026): a keyless
 *     tools/call is answered with a REAL HTTP 401 + WWW-Authenticate (RFC 6750 / MCP authorization),
 *     whose JSON-RPC error carries a machine-readable problem (code missing_api_key, fix, docs), so
 *     agents and MCP clients can start their sign-in instead of parsing prose. OFF unless
 *     EZSTAT_MCP_PROBLEM_DETAILS=on; off = the old in-band tool error (HTTP 200, isError: true).
 *   - an invalid key surfaces the EzStat API's 401/403 as a clean tool error.
 *
 * STATELESS: each POST builds a fresh McpServer + StreamableHTTPServerTransport
 * (`sessionIdGenerator: undefined`). No session state is held between requests,
 * so restarts lose nothing and any request can land on any worker.
 */

import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { EzStatConfigError, loadConfigForKey } from "./config.js";
import { EzStatClient } from "./ezstat-client.js";
import { problemDetailsOn } from "./flags.js";
import { buildServer, TOOL_NAMES, TOOL_READ_ONLY, toolAllowed, type ToolFilter } from "./server.js";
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

const TRUE_WORDS = new Set(["1", "true", "yes", "on"]);
const FALSE_WORDS = new Set(["", "0", "false", "no", "off"]);

/** A30: read the per-connection tool filter. Unknown tool names are refused, never ignored. */
export function parseToolFilter(
  url: URL,
  headers: http.IncomingHttpHeaders,
  env: NodeJS.ProcessEnv = process.env,
): { filter: ToolFilter | undefined } | { error: string } {
  // Off switch (default OFF): without EZSTAT_MCP_TOOL_FILTER=on the params and headers are
  // ignored and every connection gets today's full tool list.
  if ((env.EZSTAT_MCP_TOOL_FILTER ?? "").trim().toLowerCase() !== "on") return { filter: undefined };
  const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

  // readonly: a bare ?readonly (or ?readonly= / an empty header) means TRUE. Query and header
  // combine strictly: readonly if either says so.
  const roValues: string[] = [];
  if (url.searchParams.has("readonly")) roValues.push((url.searchParams.get("readonly") ?? "").trim().toLowerCase());
  const roHeader = one(headers["x-ezstat-mcp-readonly"]);
  if (roHeader !== undefined) roValues.push(roHeader.trim().toLowerCase());
  let readonly = false;
  for (const v of roValues) {
    if (v === "" || TRUE_WORDS.has(v)) readonly = true;
    else if (!FALSE_WORDS.has(v)) return { error: "readonly must be true or false (a bare readonly means true)." };
  }

  // tools: query and header combine strictly: only tools named in both.
  const lists: string[][] = [];
  const known = new Set<string>(TOOL_NAMES);
  for (const raw of [url.searchParams.has("tools") ? (url.searchParams.get("tools") ?? "") : undefined, one(headers["x-ezstat-mcp-tools"])]) {
    if (raw === undefined) continue;
    const list = raw.split(",").map((t) => t.trim()).filter(Boolean);
    const unknown = list.filter((t) => !known.has(t));
    if (unknown.length > 0 || list.length === 0) {
      return { error: "Unknown tool in tools=: " + (unknown.join(", ") || "(empty)") + ". Valid tools: " + TOOL_NAMES.join(", ") + "." };
    }
    lists.push(list);
  }
  const tools = lists.length === 0 ? undefined : lists.reduce((a, b) => a.filter((t) => b.includes(t)));
  if (!readonly && tools === undefined) return { filter: undefined };
  const filter: ToolFilter = { readonly, tools };
  if (!TOOL_NAMES.some((name) => toolAllowed(name, TOOL_READ_ONLY[name] ? { readOnlyHint: true } : { readOnlyHint: false }, filter))) {
    return { error: "This readonly/tools combination leaves no tools. Valid tools: " + TOOL_NAMES.join(", ") + "." };
  }
  return { filter };
}

export const DEFAULT_HTTP_PORT = 8432;
export const DEFAULT_HTTP_HOST = "127.0.0.1";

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
    "No EzStat API key on this request. Send it as `Authorization: Bearer <your ezkey>` — get a key at https://ezstat.dev.",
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

/** A13: the 401 challenge for a keyless tool call. resource_metadata is added only when configured. */
export function wwwAuthenticateHeader(env: NodeJS.ProcessEnv = process.env): string {
  const prm = (env.EZSTAT_MCP_RESOURCE_METADATA_URL ?? "").trim();
  const parts = ['Bearer realm="ezstat"'];
  if (prm) parts.push('resource_metadata="' + prm.replace(/"/g, "") + '"');
  return parts.join(", ");
}

export const MISSING_KEY_PROBLEM = {
  type: "https://ezstat.dev/docs/errors#missing_api_key",
  title: "API key missing",
  status: 401,
  code: "missing_api_key",
  detail: "This MCP tool call carried no EzStat API key.",
  fix: "Send your EzStat API key as Authorization: Bearer <key> on every MCP request; get a key at https://ezstat.dev.",
  retryable: false,
} as const;

/** Methods that need the caller's key. Discovery (initialize, tools/list, prompts, resources/list) stays keyless. */
const KEYED_METHODS = new Set(["tools/call"]);

/** True when a parsed JSON-RPC body (single message or batch) contains a method that needs a key. */
export function bodyNeedsKey(parsed: unknown): boolean {
  const msgs = Array.isArray(parsed) ? parsed : [parsed];
  return msgs.some(
    (m) => !!m && typeof m === "object" && typeof (m as { method?: unknown }).method === "string" &&
      KEYED_METHODS.has((m as { method: string }).method),
  );
}


const MAX_BODY_BYTES = 4 * 1024 * 1024;

async function readBody(req: http.IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooBig = false;
  // Keep reading to the end even when too big, so the 413 is written on a live socket.
  for await (const chunk of req) {
    const b = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += b.length;
    if (size > MAX_BODY_BYTES) tooBig = true;
    else chunks.push(b);
  }
  return tooBig ? null : Buffer.concat(chunks).toString("utf8");
}

function jsonRpcError(res: http.ServerResponse, status: number, code: number, message: string, id: unknown = null): void {
  res.writeHead(status, { "content-type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }),
  );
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

/** Apps mode: answer a tool call with an in-band authentication challenge (ChatGPT linking UI). */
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
      process.stderr.write(`[ezstat-mcp-http] request error: ${message}\n`);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error");
      } else {
        res.end();
      }
    });
  });
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  makeClient: (apiKey: string) => EzStatClient,
  apps: AppsAuthConfig | null = null,
  verifier: TokenVerifier | null = null,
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

  // Apps mode: verify OAuth tokens (introspection) and per-tool scopes before the MCP transport.
  if (apps && verifier) {
    const raw = await readBody(req);
    if (raw === null) {
      jsonRpcError(res, 413, -32600, "Request body too large.");
      return;
    }
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      jsonRpcError(res, 400, -32700, "Parse error: the body is not valid JSON.");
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
  const apiKey = principal ? principal.token : bearer;
  let client: EzStatClient;
  try {
    client = apiKey ? makeClient(apiKey) : makeKeylessClient();
  } catch (err) {
    if (err instanceof EzStatConfigError) {
      client = makeKeylessClient();
    } else {
      throw err;
    }
  }

  // A13: a keyless tool call gets a real 401 challenge. The body is read here only for keyless
  // requests; it is handed to the transport already parsed, so nothing is read twice.
  if (!apps && !apiKey && problemDetailsOn()) {
    const raw = await readBody(req);
    if (raw === null) {
      jsonRpcError(res, 413, -32600, "Request body too large.");
      return;
    }
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      jsonRpcError(res, 400, -32700, "Parse error: the body is not valid JSON.");
      return;
    }
    if (bodyNeedsKey(parsedBody)) {
      const id = !Array.isArray(parsedBody) && parsedBody && typeof parsedBody === "object"
        ? ((parsedBody as { id?: unknown }).id ?? null)
        : null;
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": wwwAuthenticateHeader(),
      }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32001, message: MISSING_KEY_PROBLEM.fix, data: MISSING_KEY_PROBLEM },
          id,
        }),
      );
      return;
    }
  }


  // A30: ?readonly=true and ?tools=a,b (or X-EzStat-MCP-Readonly / X-EzStat-MCP-Tools headers).
  const filter = parseToolFilter(url, req.headers);
  if ("error" in filter) {
    jsonRpcError(res, 400, -32602, filter.error);
    return;
  }
  const effective = principal;
  const server = buildServer({
    client,
    toolFilter: filter.filter,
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
  process.stderr.write(`[ezstat-mcp-http] listening on http://${host}:${port} (stateless streamable HTTP, ${process.env.EZSTAT_MCP_PUBLIC_URL ? "apps mode (OAuth + API keys)" : "API-key mode"})\n`);

  const shutdown = (signal: NodeJS.Signals): void => {
    process.stderr.write(`[ezstat-mcp-http] received ${signal}, shutting down\n`);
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
    process.stderr.write(`[ezstat-mcp-http] fatal: ${message}\n`);
    process.exit(1);
  });
}

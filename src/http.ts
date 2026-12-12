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

/** Injectable client factory so tests can swap in a mocked EzStat backend. */
export interface HttpAppDeps {
  makeClient?: (apiKey: string) => EzStatClient;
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

function jsonRpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
  );
}

/**
 * Build the HTTP server (not yet listening) so tests can bind an ephemeral port.
 */
export function createHttpApp(deps: HttpAppDeps = {}): http.Server {
  const makeClient =
    deps.makeClient ?? ((apiKey: string): EzStatClient => new EzStatClient(loadConfigForKey(apiKey)));

  return http.createServer((req, res) => {
    void handleRequest(req, res, makeClient).catch((err) => {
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
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  // Health probe for systemd / monitoring — no auth, no MCP.
  if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ status: "ok", server: "ezstat-mcp", transport: "streamable-http" }),
    );
    return;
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

  // Per-request, per-tenant wiring: the caller's own key (or the keyless stub).
  const apiKey = bearerKey(req);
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
  let parsedBody: unknown = undefined;
  if (!apiKey && problemDetailsOn()) {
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
  const server = buildServer({ client, toolFilter: filter.filter });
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
  process.stderr.write(`[ezstat-mcp-http] listening on http://${host}:${port} (stateless streamable HTTP)\n`);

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

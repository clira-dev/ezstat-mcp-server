/**
 * OAuth 2.1 resource-server support for the hosted endpoint (ChatGPT / Codex plugin directory).
 *
 * This process is ONLY the resource server (RFC 9728 protected-resource metadata, bearer-token
 * verification, WWW-Authenticate challenges). The authorization server (authorize, token,
 * registration, introspection endpoints) belongs to the EzStat account system; see
 * docs/openai-apps.md for the exact endpoints it must provide.
 *
 * Token handling rules:
 *   - Access tokens are opaque and are verified by RFC 7662 introspection. When the introspection
 *     answer carries ezstat_api_key (EzStat's own authorization server does: the grant's dedicated
 *     API key), that key is the credential towards the EzStat API; otherwise the token itself is.
 *   - Tokens and the introspection client secret are never logged or echoed.
 *   - Legacy EzStat API keys keep working on the same endpoint unless disabled.
 */

import { createHash } from "node:crypto";

export type ChallengeStyle = "http" | "tool";

export interface AppsAuthConfig {
  /** Canonical resource identifier = the public MCP origin, e.g. https://mcp.ezstat.dev */
  resource: string;
  authorizationServers: string[];
  scopes: { read: string; write: string };
  introspectionUrl: string;
  introspectionClientId?: string;
  introspectionClientSecret?: string;
  /** OAuth access tokens issued by EzStat start with this prefix; everything else is an API key. */
  tokenPrefix: string;
  allowApiKeys: boolean;
  /** "http": 401/403 + WWW-Authenticate. "tool": HTTP 200 tool result carrying _meta["mcp/www_authenticate"]. */
  challenge: ChallengeStyle;
  cacheTtlMs: number;
  /** Plain-text token served at /.well-known/openai-apps-challenge for domain verification. */
  domainChallengeToken?: string;
  /** Host header allowlist (DNS-rebinding protection); empty = any. */
  allowedHosts: string[];
  documentationUrl: string;
  privacyUrl: string;
  termsUrl: string;
}

/** Tools that change data and therefore need the write scope. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(["track_metric", "create_alert", "delete_alert"]);

function list(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Apps mode is switched on by EZSTAT_MCP_PUBLIC_URL (+ an issuer and an introspection URL).
 * Returns null when it is not configured, which keeps the plain API-key behaviour.
 */
export function loadAppsConfig(env: NodeJS.ProcessEnv = process.env): AppsAuthConfig | null {
  const resource = (env.EZSTAT_MCP_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (!resource) return null;
  const issuers = list(env.EZSTAT_OAUTH_ISSUER);
  const introspectionUrl = (env.EZSTAT_OAUTH_INTROSPECTION_URL ?? "").trim();
  if (!/^https:\/\//.test(resource) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(resource)) {
    throw new Error("EZSTAT_MCP_PUBLIC_URL must be an https:// URL (http only for localhost).");
  }
  if (issuers.length === 0 || !introspectionUrl) {
    throw new Error("Apps mode needs EZSTAT_OAUTH_ISSUER and EZSTAT_OAUTH_INTROSPECTION_URL.");
  }
  const cache = parseInt((env.EZSTAT_OAUTH_CACHE_TTL_MS ?? "").trim() || "30000", 10);
  const challengeRaw = (env.EZSTAT_MCP_AUTH_CHALLENGE ?? "http").trim();
  return {
    resource,
    authorizationServers: issuers,
    scopes: {
      read: (env.EZSTAT_OAUTH_SCOPE_READ ?? "ezstat.read").trim() || "ezstat.read",
      write: (env.EZSTAT_OAUTH_SCOPE_WRITE ?? "ezstat.write").trim() || "ezstat.write",
    },
    introspectionUrl,
    introspectionClientId: (env.EZSTAT_OAUTH_INTROSPECTION_CLIENT_ID ?? "").trim() || undefined,
    introspectionClientSecret: (env.EZSTAT_OAUTH_INTROSPECTION_CLIENT_SECRET ?? "").trim() || undefined,
    tokenPrefix: (env.EZSTAT_OAUTH_TOKEN_PREFIX ?? "ezo_").trim() || "ezo_",
    allowApiKeys: (env.EZSTAT_MCP_ALLOW_API_KEYS ?? "true").trim().toLowerCase() !== "false",
    challenge: challengeRaw === "tool" ? "tool" : "http",
    cacheTtlMs: Number.isFinite(cache) ? Math.min(Math.max(cache, 0), 60_000) : 30_000,
    domainChallengeToken: (env.OPENAI_APPS_CHALLENGE_TOKEN ?? "").trim() || undefined,
    allowedHosts: list(env.EZSTAT_MCP_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
    documentationUrl: "https://ezstat.dev/mcp",
    privacyUrl: "https://ezstat.dev/privacy",
    termsUrl: "https://ezstat.dev/terms",
  };
}

/** RFC 9728 protected resource metadata document. */
export function protectedResourceMetadata(cfg: AppsAuthConfig): Record<string, unknown> {
  return {
    resource: cfg.resource,
    authorization_servers: cfg.authorizationServers,
    scopes_supported: [cfg.scopes.read, cfg.scopes.write],
    bearer_methods_supported: ["header"],
    resource_name: "EzStat",
    resource_documentation: cfg.documentationUrl,
    resource_policy_uri: cfg.privacyUrl,
    resource_tos_uri: cfg.termsUrl,
  };
}

export function resourceMetadataUrl(cfg: AppsAuthConfig): string {
  return cfg.resource + "/.well-known/oauth-protected-resource";
}

export function wwwAuthenticate(
  cfg: AppsAuthConfig,
  opts: { error?: "invalid_token" | "insufficient_scope"; scope?: string; description?: string } = {},
): string {
  const parts = ["resource_metadata=\"" + resourceMetadataUrl(cfg) + "\""];
  if (opts.scope) parts.push("scope=\"" + opts.scope + "\"");
  if (opts.error) parts.push("error=\"" + opts.error + "\"");
  if (opts.description) parts.push("error_description=\"" + opts.description.replace(/"/g, "'") + "\"");
  return "Bearer " + parts.join(", ");
}

export interface Principal {
  kind: "oauth" | "api-key";
  /** The credential to use towards the EzStat API. Never log it. */
  token: string;
  /** Stable opaque account id (OAuth: introspection sub; API key: hash of the key). */
  id: string;
  name?: string;
  nickname?: string;
  scopes: ReadonlySet<string> | "all";
}

export type VerifyResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: "invalid" | "unavailable"; detail: string };

export interface VerifierDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

interface IntrospectionResponse {
  active?: boolean;
  scope?: string;
  aud?: string | string[];
  resource?: string | string[];
  sub?: string;
  exp?: number;
  nbf?: number;
  iss?: string;
  name?: string;
  username?: string;
  /** EzStat authorization server extension: the grant's own API key. Never log it. */
  ezstat_api_key?: string;
}

function asArray(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

export function hashId(prefix: string, secret: string): string {
  return prefix + createHash("sha256").update(secret).digest("hex").slice(0, 24);
}

export class TokenVerifier {
  private readonly cache = new Map<string, { principal: Principal; until: number }>();
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly cfg: AppsAuthConfig,
    deps: VerifierDeps = {},
  ) {
    this.doFetch = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  /** True when this bearer value must be verified as an OAuth access token. */
  isOAuthToken(token: string): boolean {
    return token.startsWith(this.cfg.tokenPrefix) || !this.cfg.allowApiKeys;
  }

  apiKeyPrincipal(token: string): Principal {
    return { kind: "api-key", token, id: hashId("key_", token), scopes: "all" };
  }

  async verify(token: string): Promise<VerifyResult> {
    const cacheKey = createHash("sha256").update(token).digest("hex");
    const hit = this.cache.get(cacheKey);
    if (hit && hit.until > this.now()) return { ok: true, principal: hit.principal };
    if (hit) this.cache.delete(cacheKey);

    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    if (this.cfg.introspectionClientId && this.cfg.introspectionClientSecret) {
      headers.authorization =
        "Basic " + Buffer.from(this.cfg.introspectionClientId + ":" + this.cfg.introspectionClientSecret).toString("base64");
    }
    let body: IntrospectionResponse;
    try {
      const res = await this.doFetch(this.cfg.introspectionUrl, {
        method: "POST",
        headers,
        body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status >= 500 || res.status === 429) {
        return { ok: false, reason: "unavailable", detail: "introspection returned " + res.status };
      }
      if (!res.ok) return { ok: false, reason: "invalid", detail: "introspection rejected the request (" + res.status + ")" };
      body = (await res.json()) as IntrospectionResponse;
    } catch (err) {
      return { ok: false, reason: "unavailable", detail: err instanceof Error ? err.name : "introspection failed" };
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (body.active !== true) return { ok: false, reason: "invalid", detail: "token is not active" };
    if (typeof body.exp === "number" && body.exp <= nowSec) return { ok: false, reason: "invalid", detail: "token expired" };
    if (typeof body.nbf === "number" && body.nbf > nowSec + 30) return { ok: false, reason: "invalid", detail: "token not yet valid" };
    const audiences = [...asArray(body.aud), ...asArray(body.resource)].map((a) => a.replace(/\/+$/, ""));
    if (!audiences.includes(this.cfg.resource)) return { ok: false, reason: "invalid", detail: "token audience does not match this resource" };
    if (body.iss && !this.cfg.authorizationServers.map((a) => a.replace(/\/+$/, "")).includes(body.iss.replace(/\/+$/, ""))) {
      return { ok: false, reason: "invalid", detail: "token issuer is not trusted" };
    }
    if (!body.sub || !body.sub.trim()) return { ok: false, reason: "invalid", detail: "token has no subject" };

    const principal: Principal = {
      kind: "oauth",
      token: typeof body.ezstat_api_key === "string" && body.ezstat_api_key.trim() ? body.ezstat_api_key.trim() : token,
      id: body.sub,
      name: body.name,
      nickname: body.username,
      scopes: new Set((body.scope ?? "").split(/\s+/).filter(Boolean)),
    };
    const ttl = Math.min(
      this.cfg.cacheTtlMs,
      typeof body.exp === "number" ? Math.max(0, (body.exp - nowSec) * 1000) : this.cfg.cacheTtlMs,
    );
    if (ttl > 0) {
      if (this.cache.size > 1000) this.cache.clear();
      this.cache.set(cacheKey, { principal, until: this.now() + ttl });
    }
    return { ok: true, principal };
  }
}

export function hasScope(p: Principal, scope: string): boolean {
  return p.scopes === "all" || p.scopes.has(scope);
}

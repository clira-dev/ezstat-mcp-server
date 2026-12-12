# Review request for Forge: OpenAI apps OAuth (12 Dec 2026)

Requested by BOSS for Petr. Branches only: nothing is merged, deployed, applied or published.
Verdict wanted: SHIP / FIX / NO-GO per branch, with MUST items.

## What to review

| Repo | Branch | Diff range | What |
|---|---|---|---|
| Forgejo sololabs/ezstat-pc | feat/oauth-as-20261212 | 26a1634..c141da7 (3 commits; this doc adds one) | OAuth 2.1 authorization server, flag EZSTAT_OAUTH_AS (default OFF) |
| Forgejo sololabs/ezstat-pc | feat/site-support-20261212 | 26a1634..ff4ee4a (1 commit) | /support page, privacy "Apps you connect" section |
| GitHub clira-dev/ezstat-mcp-server | feat/openai-apps-rebased-20261212 | 5ca4c78..c538bec (2 commits; this doc adds one) | apps mode (rebased on 0.8.1 + A13/A30) and use of ezstat_api_key from introspection |

## Design in one paragraph

The authorization server lives in the EzStat app (it owns sign-in, sessions and api_keys); the MCP
server stays the resource server (RFC 9728 metadata, introspection, per-tool scopes). Issuer
https://app.ezstat.dev. Endpoints: /.well-known/oauth-authorization-server (RFC 8414),
/oauth/authorize (consent page; signed-out users go to /auth/login?next= and come back),
/api/oauth/decision (consent POST), /api/oauth/token (authorization_code + PKCE S256 only, refresh
rotation), /api/oauth/register (RFC 7591), /api/oauth/introspect (RFC 7662, Basic auth for the MCP
server only), /api/oauth/revoke (RFC 7009), /api/v1/oauth/grants (owner list and disconnect).
On "Allow", the grant gets ONE dedicated node-rail API key under the plan's key cap (A9 scope
read/write when scoped keys are on). Introspection returns it as ezstat_api_key and the MCP server
calls the EzStat API with it, so the EzStat API needs no change. Codes, tokens and client secrets
are stored as sha256 only; the key is sealed AES-256-GCM. Code replay and refresh-token reuse
revoke the grant and its key. Revoking the key in the dashboard makes introspection inactive.

## Tests (run 12 Dec 2026 on the MacBook, no network, no prod)

- ezstat-pc tests/oauth-as.test.ts: 24/24 pass (fake DB, same pattern as a8-agent-sandbox).
  tests/support-privacy-apps.test.ts: 2/2 pass.
- ezstat-pc full vitest: 35 files fail on each branch, all also fail on main 26a1634 in the same
  checkout (main shows 36; tests/techseo-indexnow.test.ts is flaky). No new failing file. These
  failures are environmental (shallow clone, missing local services) and predate this work.
- ezstat-pc tsc --noEmit: only the 2 errors main already has (at429-confirm-newlink,
  newest-point-chunk-url). eslint on the new files: clean.
- ezstat-pc next build (placeholder public Supabase URL, no secrets): passes; the 8 new routes
  build as dynamic.
- ezstat-pc next start smoke (local, placeholder DB): flag OFF, all OAuth routes 404; flag ON,
  metadata 200 with the endpoints above, unknown client shows the error page (no redirect),
  register with a non-ChatGPT redirect 400 invalid_redirect_uri, introspection without
  credentials 401, token with JSON body 400.
- ezstat-mcp-server: 12 files, 152/152 tests pass, typecheck clean (new test: the introspected
  key, never the token, reaches the API and is never echoed).

## Risks and decisions for Petr

1. Each connection uses one API key and counts against the plan's key cap. A plan at its cap
   gets a clear refusal (access_denied back to ChatGPT). Decision: exempt OAuth keys from the cap?
2. Engine-rail accounts are refused while the node-key cutoff is on, and with the cutoff on an
   account with no keys counts as engine-rail. If prod has the cutoff on, most new accounts
   cannot connect yet. Decision: support engine keys (they activate through the host job) or
   keep the refusal for v1.
3. Introspection hands the raw grant key to the MCP server (Basic-auth caller only, never logged,
   cached at most 60 s in memory). The alternative is the EzStat API accepting ezo_ tokens, a
   bigger change to the hot path.
4. Registration is open (no initial access token), as ChatGPT's DCR needs. Limited to exact
   https://chatgpt.com redirect URIs, 10 registrations per hour per IP. Rate limits are the app's
   in-process limiter, per worker.
5. client_name on the consent page is chosen by whoever registered. The page also shows the return
   host (chatgpt.com) and the signed-in email.
6. No retention job yet for expired codes and tokens (tables grow slowly). Founder-gated, later.
7. Migration 143 was not executed anywhere (no Postgres on the MacBook). Needs a TEST apply first.
8. The sign-in round trip (/auth/login?next=/oauth/authorize?...) was not driven in a browser.
9. Site branch: privacy "Last updated" moves 2026-12-03 to 2026-12-12 (two test pins updated);
   /support joins MARKETING_PATHS and GA4_STATIC_PATHS.

## Prod slot needs (EzStat Lead / Overseer slots, one change per slot)

1. ezstat-pc: merge after SHIP; apply migration 143 on TEST, then prod (additive; rollback is the
   drop statement in its header). Env: EZSTAT_OAUTH_AS=on, EZSTAT_OAUTH_ENC_KEY (32 random bytes,
   base64), EZSTAT_OAUTH_INTROSPECTION_CLIENT_ID, EZSTAT_OAUTH_INTROSPECTION_SECRET_SHA256. Optional:
   EZSTAT_OAUTH_RESOURCES (default https://mcp.ezstat.dev), EZSTAT_OAUTH_REDIRECT_HOSTS (default
   chatgpt.com). Rollback: EZSTAT_OAUTH_AS off, and every route 404s again.
2. Site: the support/privacy branch in a normal site slot.
3. MCP server: deploy the rebased branch with EZSTAT_MCP_PUBLIC_URL=https://mcp.ezstat.dev,
   EZSTAT_OAUTH_ISSUER=https://app.ezstat.dev,
   EZSTAT_OAUTH_INTROSPECTION_URL=https://app.ezstat.dev/api/oauth/introspect, the introspection
   client id and secret (the plain secret whose sha256 the app holds), EZSTAT_MCP_ALLOWED_HOSTS,
   OPENAI_APPS_CHALLENGE_TOKEN from the portal. Rollback: previous image.
4. A reviewer account with no MFA and demo data only.

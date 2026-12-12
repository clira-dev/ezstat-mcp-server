# EzStat in ChatGPT and Codex (OpenAI plugin / Apps SDK)

This branch turns the hosted MCP endpoint into something the OpenAI plugin directory can list: the
same seven tools, with the metadata the directory requires, an OAuth 2.1 resource-server mode, a
small chart widget, a submission package and tests. Nothing here is published or deployed.

## What is in the box

| Piece | Where | Notes |
| --- | --- | --- |
| Tools with titles, explicit read/write annotations, output schemas, structured results | src/server.ts | Same 7 tools as before. Extra tools only in apps mode: get_profile, show_stat_chart. |
| OAuth 2.1 resource server | src/apps/auth.ts, src/http.ts | RFC 9728 metadata, WWW-Authenticate challenge, token verification by introspection, scope check per tool. |
| Chart widget (MCP Apps UI) | src/apps/ui.ts | Self-contained HTML/SVG, no external requests, light and dark. |
| Plugin package | openai-plugin/ | plugin.json, mcp.json, onboarding skill, icons. `pnpm openai:plugin:zip` builds the upload ZIP. |
| Examples | examples/openai/ | Responses API and Agents SDK, Python and JavaScript, hosted MCP and function tools. |
| Tests | tests/apps-*.test.ts, tests/openai-plugin.test.ts | Tools, OAuth (full SDK client flow against a mock authorization server), widget (jsdom), package checks. |

Apps mode is off unless `EZSTAT_MCP_PUBLIC_URL` is set. Without it the server behaves exactly as before
(API key in the Authorization header, stdio and HTTP).

## Tools

| Tool | Reads or writes | Scope | Annotations (readOnly / destructive / openWorld) |
| --- | --- | --- | --- |
| list_stats | read | ezstat.read | true / false / false |
| read_stat | read | ezstat.read | true / false / false |
| ask_ezstat | read | ezstat.read | true / false / false |
| list_alerts | read | ezstat.read | true / false / false |
| show_stat_chart (apps mode) | read, renders the widget | ezstat.read | true / false / false |
| get_profile (apps mode) | read, account id and label | ezstat.read | true / false / false |
| track_metric | write | ezstat.write | false / false / false |
| create_alert | write, later calls a webhook | ezstat.write | false / false / true |
| delete_alert | write, irreversible | ezstat.write | false / true / false |

Structured results are capped at `MAX_STRUCTURED_POINTS` (1000) points per series, downsampled with
first and last kept. Fields are optional rather than nullable so strict clients accept the schemas.

## Authentication

The directory does not accept API keys, fixed bearer tokens or custom headers for a public remote
server, and its guidelines forbid asking users to paste keys. So the hosted endpoint must use OAuth.

This process is only the **resource server**. It:

- serves `/.well-known/oauth-protected-resource` (RFC 9728) pointing at the authorization server,
- answers an unauthenticated call with 401 and `WWW-Authenticate: Bearer resource_metadata=...`,
- verifies bearer tokens by RFC 7662 introspection (cached, short TTL), checks issuer, audience and
  expiry, and returns 503 (not 401) if the authorization server is down,
- checks scopes per tool (read tools need ezstat.read, write tools ezstat.write) and answers with 403
  insufficient_scope, or with a tool result carrying `_meta["mcp/www_authenticate"]` when
  EZSTAT_MCP_AUTH_CHALLENGE=tool so ChatGPT can start re-authorisation for just that tool,
- keeps accepting legacy EzStat API keys on the same endpoint (EZSTAT_MCP_ALLOW_API_KEYS=false turns
  that off),
- never logs or echoes tokens.

### The authorization server (EzStat app, branch feat/oauth-as-20261212 on ezstat-pc)

The authorization server lives in the EzStat app (ezstat-pc), which owns sign-in, sessions and API
keys. It is off unless EZSTAT_OAUTH_AS=on (plus EZSTAT_OAUTH_ENC_KEY and the introspection
credential); every route answers 404 while it is off. Issuer: https://app.ezstat.dev.

| What | URL |
|---|---|
| RFC 8414 metadata | https://app.ezstat.dev/.well-known/oauth-authorization-server |
| Authorization (consent, EzStat sign-in) | https://app.ezstat.dev/oauth/authorize |
| Token (authorization_code + PKCE S256, refresh rotation) | https://app.ezstat.dev/api/oauth/token |
| RFC 7591 dynamic client registration | https://app.ezstat.dev/api/oauth/register |
| RFC 7662 introspection (this server only, Basic auth) | https://app.ezstat.dev/api/oauth/introspect |
| RFC 7009 revocation | https://app.ezstat.dev/api/oauth/revoke |
| Owner's connected apps (session) | GET/DELETE https://app.ezstat.dev/api/v1/oauth/grants |

How an account maps to the EzStat API: when the owner allows an app, the authorization server mints
one dedicated API key for that grant (under the plan's key cap). Introspection returns it as
ezstat_api_key, and this server then calls the EzStat API with that key, so the EzStat API needs no
change. Tokens start with ezo_. Redirect URIs allowed by default: https://chatgpt.com/* (exact URIs
registered per client), including https://chatgpt.com/connector_platform_oauth_redirect and
https://chatgpt.com/connector/oauth/{callback_id}. The resource (RFC 8707) must equal
EZSTAT_MCP_PUBLIC_URL (default on both sides: https://mcp.ezstat.dev).

Still needed before go-live: a reviewer account that needs no MFA, SMS or email code (see the
submission pack), migration 143 applied, and the env on both sides.

## Configuration (apps mode)

| Variable | Required | Meaning |
| --- | --- | --- |
| EZSTAT_MCP_PUBLIC_URL | yes (switches apps mode on) | Public origin, e.g. https://mcp.ezstat.dev. Used as the resource identifier. |
| EZSTAT_OAUTH_ISSUER | yes | Authorization server issuer URL(s), comma separated. |
| EZSTAT_OAUTH_INTROSPECTION_URL | yes | RFC 7662 endpoint. |
| EZSTAT_OAUTH_INTROSPECTION_CLIENT_ID / _SECRET | if the endpoint needs them | Never commit the secret. |
| EZSTAT_OAUTH_SCOPE_READ / _WRITE | no | Default ezstat.read and ezstat.write. |
| EZSTAT_OAUTH_TOKEN_PREFIX | no | Default `ezo_`; tokens without it are treated as API keys. |
| EZSTAT_OAUTH_CACHE_TTL_MS | no | Introspection cache, default 30000, max 60000. |
| EZSTAT_MCP_ALLOW_API_KEYS | no | Default true. |
| EZSTAT_MCP_AUTH_CHALLENGE | no | http (default) or tool. |
| EZSTAT_MCP_ALLOWED_HOSTS | recommended | Host-header allowlist (DNS-rebinding protection), e.g. mcp.ezstat.dev. |
| OPENAI_APPS_CHALLENGE_TOKEN | at submission | Served as plain text at /.well-known/openai-apps-challenge for domain verification. |

## Run it locally (no network, no real account)

```bash
pnpm install
pnpm openai:local            # mock EzStat API :8791, MCP server :8432, mock OAuth server
# endpoint and a MOCK access token are written to .local-run.json (git-ignored)
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8432/ --transport http \
  --header "Authorization: Bearer $(node -p 'require("./.local-run.json").token')" --method tools/list
```

Without a token the Inspector gets the 401 challenge and tries to start the OAuth flow, which is the
expected behaviour. `pnpm test` runs everything, including a full OAuth flow with the MCP SDK client.
`npx tsx scripts/widget-preview.ts /tmp/wp` writes light and dark widget previews you can open in a browser.

## Package and submit (needs the owner; not done here)

```bash
pnpm openai:plugin:validate          # limits from the published submission docs
pnpm openai:plugin:zip ezstat.zip    # plugin.json at the ZIP root
```

Then follow the steps in the submission pack: deploy with apps mode and a public HTTPS hostname,
serve the domain challenge, upload the ZIP in the Plugins portal under a verified developer identity,
connect the server, add the reviewer account and the demo video URL, and submit. After publication
OpenAI rescans the server daily, so keep tool names, annotations and schemas stable.

## Security notes

- The widget makes no network requests; its CSP in the tool metadata allows none.
- The Host allowlist, a 1 MB body limit and stateless transport (no session ids) are on in apps mode.
- Tool errors never include tokens or keys (the existing scrubber runs on every message).
- Write tools are marked as writes so ChatGPT asks the user before calling them.

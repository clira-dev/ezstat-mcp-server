# EzStat MCP Server

[![clira-dev/ezstat-mcp-server MCP server](https://glama.ai/mcp/servers/clira-dev/ezstat-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/clira-dev/ezstat-mcp-server)

A standalone [Model Context Protocol](https://modelcontextprotocol.io) server for
[EzStat](https://ezstat.dev). Let Claude / Cursor / any MCP-compatible agent **push and read your
metrics natively** — no copy-paste, no dashboard hop. This is the product behind the
"metrics your agents write and read themselves" positioning: every agent that touches your
code can also touch your observability.

The server speaks **stdio** (the standard transport for local agent runners) and — as a
hosted endpoint at **`https://mcp.ezstat.dev`** — **streamable HTTP**, exposing the same
seven focused tools, two resources and three prompts. Each tool description is written for an agent audience so the model
knows when to call it.

## Hosted endpoint — zero install

Agents can connect to the hosted streamable-HTTP endpoint with nothing but an EzStat API
key — no npm install, no local process:

```json
{
  "mcpServers": {
    "ezstat": {
      "type": "http",
      "url": "https://mcp.ezstat.dev",
      "headers": {
        "Authorization": "Bearer ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

This snippet is not for Cline — see the Cline section below, or run `cline mcp add --transport http https://mcp.ezstat.dev`.

- **Multi-tenant**: every request carries *your* key as `Authorization: Bearer <key>`;
  the server holds no key of its own and each connection only ever sees its own account.
- **Discovery is free**: `initialize` and `tools/list` work without a key, so clients and
  registry inspectors can introspect the tool surface before you configure anything.
- **Tool calls require the key**: a call without one (or with an invalid one) returns a
  clean in-band MCP tool error telling the agent what to send — never a hang or a crash.
- **Stateless**: no sessions are issued or required; each POST is self-contained.

This hosted endpoint is also declared as a remote in `server.json`'s `remotes` entry, so
MCP registries can list it as a hosted server.

The stdio transport below remains fully supported and is still the right choice when you
want the server running locally under your own runner.

## Tools

| Tool           | Access            | What it does                                                                                       |
| -------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `track_metric` | Write (paid plans) | Record a metric point your app "produced" — counter (+N, default +1) or gauge (e.g. 42.5 ms).      |
| `ask_ezstat` | Read (every plan) | Ask a natural-language question about your metrics (the agent-read path).                         |
| `read_stat` | Read (every plan) | Structured read of a stat: latest value + series + summary (count/min/max/avg/sum) for a window.   |
| `list_stats` | Read (every plan) | List the account's metrics (names and types).                                                      |
| `create_alert` | Write (paid plans) | Create a webhook alert on a stat (threshold / %-change / heartbeat / sustained).                   |
| `list_alerts` | Read (every plan) | List the account's alerts (id, stat, condition, channel, enabled, last trigger time).              |
| `delete_alert` | Write (paid plans) | Delete an alert by id.                                                                             |

**Plans.** On the Free plan MCP is read-only: the read tools `ask_ezstat`, `read_stat`, `list_stats` and `list_alerts` work, and the write tools `track_metric`, `create_alert` and `delete_alert` are refused with a tool error with code `mcp_read_only`. On Free, record data with the HTTP API or an SDK and manage alerts on the dashboard. Indie, Pro and Scale get full MCP read/write.

Every tool has a title and the MCP annotation hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and returns `structuredContent` matching its `outputSchema` next to the text result.

### Resources

| URI                     | What it returns                                                                 | Access            |
| ----------------------- | ------------------------------------------------------------------------------- | ----------------- |
| `ezstat://stats`        | The account's stats (names, types, descriptions) as JSON.                       | Read (every plan) |
| `ezstat://stats/{name}` | One stat's recent values, series and summary for the last 24 hours, as JSON.    | Read (every plan) |

### Prompts

| Prompt            | What it does                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `chart_metric`    | Read one stat's recent values and describe its trend.                                                |
| `set_alert`       | Plan and create a webhook alert on a stat (creating alerts is a write, so paid plans only via MCP).   |
| `analyze_metrics` | List the account's stats and answer a question about them.                                           |

## Install (Claude Desktop / Claude Code / Cursor / Cline)

Agent installers can follow [llms-install.md](https://github.com/clira-dev/ezstat-mcp-server/blob/main/llms-install.md).

### One-line install (stdio)

Primary — run the server with no global install:

```bash
npx -y ezstat-mcp-server
```

Alternative — install globally, then run `ezstat-mcp-server`:

```bash
npm install -g ezstat-mcp-server
# or: pnpm add -g ezstat-mcp-server
```

### Configure the MCP client

Get your API key in **Settings** at [ezstat.dev](https://ezstat.dev). Onboarding also shows
the key once — keep it somewhere safe. Keys are 40 characters and start with `ss_`
(for example `ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`). Never hardcode a real key or print it in logs.

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json` on
macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "ezstat": {
      "command": "npx",
      "args": ["-y", "ezstat-mcp-server"],
      "env": {
        "EZSTAT_API_KEY": "ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

If you installed globally, use `"command": "ezstat-mcp-server"` and omit `args`.

**Cursor** (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "ezstat": {
      "command": "npx",
      "args": ["-y", "ezstat-mcp-server"],
      "env": {
        "EZSTAT_API_KEY": "ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

**Cline** (`~/.cline/data/settings/cline_mcp_settings.json`):

stdio (primary):

```json
{
  "mcpServers": {
    "ezstat": {
      "command": "npx",
      "args": ["-y", "ezstat-mcp-server"],
      "env": {
        "EZSTAT_API_KEY": "ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

Hosted — Cline needs `"type": "streamableHttp"` (Claude, Cursor, and a project `.mcp.json`
keep `"type": "http"`, which those clients use to select streamable HTTP):

```json
{
  "mcpServers": {
    "ezstat": {
      "type": "streamableHttp",
      "url": "https://mcp.ezstat.dev",
      "headers": {
        "Authorization": "Bearer ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

## About EzStat

[EzStat](https://ezstat.dev) is a dead-simple hosted metrics service: **one HTTP POST in,
a live chart out**. No SDK, no collector daemon, no YAML, no dashboard builder. Counters
and value/gauge stats auto-create on first POST; charts, share/embed, and CSV/JSON export
are built in, and **Ask-Your-Data** (live) answers plain-English questions from your own
metrics, with every number verified against the retrieved data before it reaches you.

**Start free — 10 tracked stats, no card.** Then flat monthly plans: **$19 / $49 / $99**
(Indie / Pro / Scale), billed monthly in USD, + tax where applicable — see
[ezstat.dev/pricing](https://ezstat.dev/pricing). Your data is yours: export any time,
cancel any time. **Alerts** come with the paid plans — up to 10 (Indie), 25 (Pro) or 150
(Scale) — delivered by email, webhook or Slack. **Anomaly detection** and **metric correlations**
are live on Pro and up. Features that
are not shipped yet (digests) are marked *coming soon* on the site rather than sold — what
you see live is what works.

### Coming from StatHat?

If your `api.stathat.com` calls stopped and your dashboards went dark: EzStat speaks
**StatHat's wire format** — the same `/ez`, `/c`, `/v` endpoints, same params, same
response. The migration is usually one line:

```bash
# before
curl -X POST https://api.stathat.com/ez -d "stat=messages sent" -d "ezkey=KEY" -d "count=1"
# after — change the host, use your EzStat key; stats auto-create
curl -X POST https://api.ezstat.dev/ez -d "stat=messages sent" -d "ezkey=EZSTAT_KEY" -d "count=1"
```

**One gotcha, and it is the important one: check the response BODY, not the status code.**
Because the wire format is StatHat's, a *rejected* write (stale key, wrong key, quota hit)
still returns **HTTP 200**, with the verdict in the body — `{"status":200,"msg":"ok"}` means
recorded, `{"status":"error","msg":"..."}` means it was not. An unmodified StatHat client
reports those as successes while your charts keep rendering old data, so nothing looks
broken. New code should send `X-EzStat-Strict: 1` on `/ez` and get real HTTP status codes
instead. (This server already does the right thing: it treats an `error` body as a failure
regardless of the HTTP code.) After switching, confirm points are *arriving* with
[ezstat.dev/tools/ezstat-verify.py](https://ezstat.dev/tools/ezstat-verify.py) — documented
at [ezstat.dev/docs#verify](https://ezstat.dev/docs#verify).

Most StatHat client libraries take a base-URL override in one line. Saved a StatHat
CSV/JSON export? The importer recreates your stats and backfills history (8 MB / 500k
points per file). Full guide: [docs/stathat-migration.md](https://github.com/clira-dev/ezstat-mcp-server/blob/main/docs/stathat-migration.md) ·
[ezstat.dev/migrate/stathat](https://ezstat.dev/migrate/stathat) — including the migrator
deal: free tier to see it live first, a 12-month price-lock, and white-glove import for
the first 25 migrations.

### Why agent-native metrics

Your coding agent deploys, tests, and ships — it should also be the one tracking and
reading the numbers. That's this server: metrics your agents write and read themselves.
The reasoning: [docs/agent-native-metrics.md](https://github.com/clira-dev/ezstat-mcp-server/blob/main/docs/agent-native-metrics.md) · comparison
with StatHat/StatFlow/Datadog: [ezstat.dev/vs](https://ezstat.dev/vs).

## Environment variables

| Variable               | Required | Default                       | Notes                                                          |
| ---------------------- | -------- | ----------------------------- | -------------------------------------------------------------- |
| `EZSTAT_API_KEY`       | **yes**  | —                             | Your EzStat API key (from Settings). Never hardcode. Never log. |
| `EZSTAT_BASE_URL`      | no       | `https://api.ezstat.dev`      | Override for staging / self-hosted.                            |
| `EZSTAT_TIMEOUT_MS`    | no       | `10000`                       | Per-request timeout in milliseconds.                           |
| `EZSTAT_INGEST_PATH`   | no       | `/api/ez`                     | Override if you proxy the EZ endpoint.                         |
| `EZSTAT_QUERY_PATH`    | no       | `/api/v1/query`               | Ask-Your-Data path.                                            |
| `EZSTAT_STATS_LIST_PATH` | no     | `/api/v1/stats`               | Stats list path.                                               |

A starter `.env.example` is shipped. Variable names only:

```
EZSTAT_API_KEY
EZSTAT_BASE_URL
EZSTAT_TIMEOUT_MS
EZSTAT_QUERY_PATH
```


## How it talks to EzStat

The tools map to real EzStat API routes (all auth by EzStat API key):

| Tool           | Access            | What it does                                                                                       |
| -------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `track_metric` | Write (paid plans) | POST   | `/api/ez`                  | `ezkey` in JSON body                  |
| `ask_ezstat` | Read (every plan) | POST   | `/api/v1/query`            | `Authorization: Bearer <ezkey>`       |
| `read_stat` | Read (every plan) | GET    | `/api/v1/stats/:name`      | `Authorization: Bearer <ezkey>`       |
| `list_stats` | Read (every plan) | GET    | `/api/v1/stats`            | `Authorization: Bearer <ezkey>`       |
| `create_alert` | Write (paid plans) | POST   | `/api/v1/alerts`           | `Authorization: Bearer <ezkey>`       |
| `list_alerts` | Read (every plan) | GET    | `/api/v1/alerts`           | `Authorization: Bearer <ezkey>`       |
| `delete_alert` | Write (paid plans) | DELETE | `/api/v1/alerts/:id`       | `Authorization: Bearer <ezkey>`       |

**Plans.** On the Free plan MCP is read-only: the read tools `ask_ezstat`, `read_stat`, `list_stats` and `list_alerts` work, and the write tools `track_metric`, `create_alert` and `delete_alert` are refused with a tool error with code `mcp_read_only`. On Free, record data with the HTTP API or an SDK and manage alerts on the dashboard. Indie, Pro and Scale get full MCP read/write.

Every tool has a title and the MCP annotation hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and returns `structuredContent` matching its `outputSchema` next to the text result.

### Resources

| URI                     | What it returns                                                                 | Access            |
| ----------------------- | ------------------------------------------------------------------------------- | ----------------- |
| `ezstat://stats`        | The account's stats (names, types, descriptions) as JSON.                       | Read (every plan) |
| `ezstat://stats/{name}` | One stat's recent values, series and summary for the last 24 hours, as JSON.    | Read (every plan) |

### Prompts

| Prompt            | What it does                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `chart_metric`    | Read one stat's recent values and describe its trend.                                                |
| `set_alert`       | Plan and create a webhook alert on a stat (creating alerts is a write, so paid plans only via MCP).   |
| `analyze_metrics` | List the account's stats and answer a question about them.                                           |

- `track_metric` calls the StatHat-compatible EZ ingest (`{"ezkey","stat","count"?,"value"?,"t"?}`).
  Counter semantics: omit both `count` and `value` to record `count=1` (counter +1).
- `ask_ezstat` calls Ask-Your-Data (`{"query":"..."}` → `{answer, data, intent, ...}`).
  This is the agent read path — count it as an agent read for usage tracking.
- `read_stat` returns the stat's recent series + summary; pass `from`/`to` (Unix seconds,
  converted to ISO 8601 at the HTTP boundary) to bound the window. Omit `from` for the
  last 24 hours. The tool does not take a `resolution` parameter: bucket width is
  auto-derived from the requested span (≤6h → minute, ≤7d → hour, >7d → day). A
  client-supplied `resolution` would be discarded.
- `list_stats` returns the account's stats; pass `type` to filter to `counter` or `value`.
- To delete a stat and all its points, call `DELETE /api/v1/stats/:name` with
  `Authorization: Bearer <key>`. That delete is irreversible. Writers are not stopped:
  a later ingest under the same name auto-creates the stat again. This server does not
  expose a delete-stat tool; use the HTTP API (or the dashboard) for that.

## Build & run locally

```bash
pnpm install
pnpm build
pnpm start       # stdio MCP server
pnpm test        # fully mocked network, no real HTTP
pnpm dev
```

`pnpm start` requires `EZSTAT_API_KEY` to be set; the server exits with a clear error
otherwise (and never logs the key).

## Security

- The API key is read **only** from `EZSTAT_API_KEY` — never hardcoded, never printed.
- All error messages are scrubbed: the API key is never included in tool results.
- HTTP errors carry a stable machine-readable `code` (`unauthorized`, `rate_limited`,
  `timeout`, `not_found`, `server_error`, ...) and a human-readable `message` safe to relay.
- Tests mock the network — no real HTTP leaves the test process.
- Every request to the EzStat API carries `X-EzStat-Client: mcp`. On the Free plan the API keeps MCP
  read-only: `track_metric`, `create_alert` and `delete_alert` come back as a tool error with code
  `mcp_read_only` and an upgrade pointer; `ask_ezstat`, `read_stat`, `list_stats` and `list_alerts` keep
  working. Indie, Pro and Scale get full read/write.

## Registry metadata

For MCP registry listings:

- **Name**: `dev.ezstat/ezstat-mcp-server`
- **Display name**: EzStat
- **Description**: Push and read metrics with EzStat from any AI agent. Track counters and
  values, then ask natural-language questions over your production telemetry.
- **Homepage**: <https://ezstat.dev>
- **Transport**: `stdio` (local) + `streamable-http` (hosted at `https://mcp.ezstat.dev`)
- **License**: MIT
- **Repository**: this package's source

The `mcp` block in `package.json` carries the same metadata so registry crawlers pick it up.

## License

MIT.

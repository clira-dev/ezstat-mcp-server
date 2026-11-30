# Install EzStat MCP (for AI installers)

Follow these three steps. Do not publish packages or change versions.

## 1. Get the API key

Sign in at [https://ezstat.dev](https://ezstat.dev) and generate an API key in **Settings**.
Onboarding also shows the key once — store it. Keys are 40 characters and start with `ss_`
(for example `ss_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`). Never commit a real key or print
it in logs.

## 2. Add the client config

The Official MCP Registry name is `dev.ezstat/ezstat-mcp-server`. The hosted endpoint is
`https://mcp.ezstat.dev`.

**Hosted (no local process).** For Claude, Cursor, or a project `.mcp.json`, `"type": "http"`
selects streamable HTTP:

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

This snippet is not for Cline — use the Cline block below, or run
`cline mcp add --transport http https://mcp.ezstat.dev`.

For **Cline**, write `~/.cline/data/settings/cline_mcp_settings.json` and use
`"type": "streamableHttp"` for the hosted endpoint:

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

**Local stdio** — primary command is `npx -y ezstat-mcp-server` (global `npm install -g ezstat-mcp-server` is the alternative):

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

Put that block in the client's config file (Claude Desktop, `~/.cursor/mcp.json`, or the
Cline path above).

## 3. Verify

Reload or reconnect the MCP client, then call `list_stats`. A successful call returns the
account's stats, or an empty list if none exist yet. A missing or wrong key returns an
in-band tool error — fix the key and retry.

See the [README](https://github.com/clira-dev/ezstat-mcp-server/blob/main/README.md) for
tool names, environment variable names, and the hosted vs stdio options.

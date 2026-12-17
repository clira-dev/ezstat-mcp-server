# Changelog

## 0.8.2 - 2026-12-17

- `create_alert` accepts `channel`: `"email"` or `"webhook"`. `webhook_url` is now optional.
  Default: `webhook` when `webhook_url` is given (0.8.1 callers unchanged), otherwise `email`,
  so a Free account can create its 1 email alert through MCP. An email alert is sent as
  `{channel:"email"}` with no `channel_config` (POST /api/v1/alerts contract). `channel:"webhook"`
  without `webhook_url`, and `channel:"email"` with a `webhook_url`, are refused before any API call.
- Removed stale copy saying email delivery was coming soon / webhook only, and the legacy
  refusal text saying MCP is read-only on Free: MCP tools read and write on every plan, Free included.
- README: Free includes 1 email threshold alert; paid plans 10 (Indie), 25 (Pro), 150 (Scale).
- `set_alert` prompt suggests an email alert unless a webhook URL is given.

## 0.8.1 - 2026-12-12

- Every request to the EzStat API now carries the header `X-EzStat-Client: mcp`.
- If the API refuses a write for plan reasons, the server returns a tool error with code
  `mcp_read_only` and a pointer to the HTTP API, the SDKs, the dashboard and the upgrade page.
  Read tools (`ask_ezstat`, `read_stat`, `list_stats`, `list_alerts`) are unchanged.
- Any other 403 keeps its existing `unauthorized` mapping.
- `server.json` (official MCP registry metadata) version set to 0.8.1.
- Tool titles and the four MCP annotation hints on every tool: the read tools (`ask_ezstat`,
  `read_stat`, `list_stats`, `list_alerts`) are `readOnlyHint: true`; the write tools
  (`track_metric`, `create_alert`, `delete_alert`) are `readOnlyHint: false`, and `delete_alert`
  is `destructiveHint: true`.
- `outputSchema` and `structuredContent` on every tool, alongside the unchanged text result.
- Resources: `ezstat://stats` (stat list) and `ezstat://stats/{name}` (one stat's recent values).
- Prompts: `chart_metric`, `set_alert`, `analyze_metrics`.
- Tool descriptions, server instructions and README state that MCP is on every plan, within plan limits.
- `@modelcontextprotocol/sdk` upgraded to 1.32.2 (latest MCP protocol version 2025-11-25).

## 0.8.0

- Previous public release.

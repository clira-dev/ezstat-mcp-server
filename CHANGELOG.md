# Changelog

## 0.8.1 (unreleased)

- Every request to the EzStat API now carries the header `X-EzStat-Client: mcp`.
- When the API refuses a write because the account is on the Free plan, where MCP is read-only
  (`track_metric`, `create_alert`, `delete_alert`), the server returns a tool error with code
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
- Tool descriptions, server instructions and README state the plan split: on the Free plan MCP is
  read-only, so the write tools are refused there; read tools, resources and prompts work on every plan.
- `@modelcontextprotocol/sdk` upgraded to 1.32.2 (latest MCP protocol version 2025-11-25).

## 0.8.0

- Previous public release.

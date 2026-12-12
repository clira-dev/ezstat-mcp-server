# Changelog

## 0.8.1 (unreleased)

- Every request to the EzStat API now carries the header `X-EzStat-Client: mcp`.
- When the API refuses a write because the account is on the Free plan, where MCP is read-only
  (`track_metric`, `create_alert`, `delete_alert`), the server returns a tool error with code
  `mcp_read_only` and a pointer to the HTTP API, the SDKs, the dashboard and the upgrade page.
  Read tools (`ask_ezstat`, `read_stat`, `list_stats`, `list_alerts`) are unchanged.
- Any other 403 keeps its existing `unauthorized` mapping.
- `server.json` (official MCP registry metadata) version set to 0.8.1.

## 0.8.0

- Previous public release.

---
name: get-started
description: Set up and try EzStat after install. Use when the user has just installed the EzStat plugin, asks how to get started, or wants a quick tour of what it can do with their metrics.
---

# Get started with EzStat

EzStat keeps the user's product metrics (counters and gauges). This plugin reads them, charts them, records new points and manages alerts, always for the single EzStat account the user signed in with.

## First run

1. If the EzStat tools are not available yet, tell the user to connect their EzStat account when ChatGPT or Codex asks, using the normal sign-in. Never ask the user to paste an API key or password into the chat.
2. Call `get_profile` if it is available to confirm which account is connected, then call `list_stats`.
3. Offer three next steps based on what exists: ask a question (`ask_ezstat`), see one stat as a chart (`show_stat_chart`), or review alerts (`list_alerts`).

## Rules

- Prefer `ask_ezstat` for open questions across many stats, and `read_stat` for exact numbers from one stat. Use `show_stat_chart` only when the user wants to see a metric over time.
- Quote numbers from tool results. Never invent values or stat names; call `list_stats` when unsure.
- `track_metric`, `create_alert` and `delete_alert` change data. State what will change and get the user's go-ahead before calling them. Deleting an alert cannot be undone.
- If a tool reports that alerts are not available on the account, say so plainly and stop.
- Stay within the connected account. Do not try to reach other accounts or other services.

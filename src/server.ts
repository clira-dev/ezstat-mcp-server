/**
 * Build the MCP server with the EzStat tools.
 *
 * Tool surface (the model reads each description to decide when to call it):
 *   - track_metric  : record a metric point your app "produced".   (write, additive)
 *   - ask_ezstat    : ask a natural-language question about your metrics.   (read-only)
 *   - read_stat     : structured read of one stat (series + summary).   (read-only)
 *   - list_stats    : list the account's stats (names + types).   (read-only)
 *   - create_alert / list_alerts / delete_alert : webhook alerts.
 *
 * Every tool carries explicit MCP annotations (readOnlyHint, destructiveHint, openWorldHint,
 * idempotentHint), an outputSchema and structuredContent next to the human-readable text, so
 * hosts such as ChatGPT, Codex, Claude and Cursor can validate results and chain tools.
 *
 * Optional "apps" extras (hosted HTTP deployment for the ChatGPT app directory, see
 * docs/openai-apps.md): per-tool OAuth securitySchemes, a read-only get_profile tool and a
 * show_stat_chart render tool backed by an MCP Apps UI resource.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EzStatClient } from "./ezstat-client.js";
import type { ReadStatResult, TrackMetricInput } from "./ezstat-client.js";
import { registerChartUi, type ChartUiOptions } from "./apps/ui.js";

export const SERVER_VERSION = "0.8.0";

const STAT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Upper bound of points returned in structuredContent (evenly downsampled above it). */
export const MAX_STRUCTURED_POINTS = 1000;

const trackMetricSchema = {
  stat: z
    .string()
    .min(1)
    .max(128)
    .describe(
      "Name of the metric to record (e.g. \"page_views\", \"api.latency_ms\", \"checkout.success\"). Allowed chars: letters, numbers, underscores, hyphens, dots. Auto-created on first use.",
    ),
  count: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .optional()
    .describe(
      "For COUNTER stats: how much to increment by. Omit (or set with `value`) for a gauge/measurement stat. If both `count` and `value` are omitted, this defaults to +1.",
    ),
  value: z
    .number()
    .finite()
    .optional()
    .describe(
      "For VALUE/gauge stats: the measurement to record (e.g. 42.5 for \"load time ms\"). Omit for a counter increment.",
    ),
  timestamp: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional Unix-seconds timestamp for back-dated datapoints. Omit for \"now\"."),
};

const askSchema = {
  query: z
    .string()
    .min(1)
    .max(2_000)
    .describe(
      "Natural-language question about your metrics. Examples: \"What was my peak request rate yesterday?\", \"Top 5 fastest growing stats this week\", \"Compare signups vs cancellations last 7 days\".",
    ),
};

// from/to are accepted as Unix-seconds (intuitive for agents) but the EzStat API expects
// ISO 8601 (Date.parse rejects bare integers). The conversion happens in
// ezstat-client.readStat. A resolution parameter is NOT exposed: the API derives bucket
// width from the requested span, so any client-supplied value would be silently discarded.
const readStatSchema = {
  name: z.string().min(1).max(128).describe("Exact stat name to read."),
  from: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Unix-seconds lower bound (inclusive). Sent to the API as ISO 8601; omit for \"last 24 hours\"."),
  to: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Unix-seconds upper bound (inclusive). Sent to the API as ISO 8601; omit for \"now\"."),
};

const listStatsSchema = {
  type: z
    .enum(["counter", "value"])
    .optional()
    .describe("Optional filter by stat type (\"counter\" for monotonically increasing, \"value\" for gauges)."),
};

const createAlertSchema = {
  stat: z.string().min(1).max(128).describe("Name of the stat to alert on (as shown by list_stats)."),
  condition_type: z
    .enum(["above", "below", "pct_change", "heartbeat", "missing_data", "sustained"])
    .describe("above/below: value crosses threshold. pct_change: % move over window_minutes. heartbeat/missing_data: no data for window_minutes. sustained: value stays above threshold for N consecutive evaluations (N=consecutive_required)."),
  threshold: z.number().finite().describe("The boundary value (for heartbeat/missing_data use 0)."),
  window_minutes: z.number().int().positive().max(10080).optional()
    .describe("Staleness window for heartbeat/missing_data, lookback for pct_change (minutes)."),
  consecutive_required: z.number().int().min(1).max(20).optional()
    .describe("For sustained: number of consecutive evaluations the condition must hold before the alert fires. Omit (default 1) to fire on the first evaluation, equivalent to above."),
  webhook_url: z.string().url().max(500)
    .describe("Public HTTPS receiver for the alert payload (private/internal targets are refused). Email delivery is coming soon: webhook/Slack only for now."),
  cooldown_minutes: z.number().int().positive().max(10080).optional()
    .describe("Minimum minutes between repeat fires (default 60)."),
};

const listAlertsSchema = {};

const deleteAlertSchema = {
  alert_id: z.string().min(1).describe("Alert id (as shown by list_alerts)."),
};

// ─── Output schemas (structuredContent) ──────────────────────────────────────

const pointShape = z.object({ t: z.number().describe("Unix seconds"), v: z.number() });
// Optional (absent) instead of nullable: a single-type JSON Schema is the most portable dialect.
const summaryShape = z
  .object({
    count: z.number().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    avg: z.number().optional(),
    sum: z.number().optional(),
    truncated: z.boolean(),
  })
  .optional();

const statOutputShape = {
  name: z.string(),
  type: z.string().optional(),
  description: z.string().optional(),
  summary: summaryShape,
  point_count: z.number().int().describe("Number of points the API returned for the range."),
  points: z.array(pointShape).describe("The series (evenly downsampled when above " + MAX_STRUCTURED_POINTS + " points)."),
  downsampled: z.boolean(),
};

const trackOutputShape = {
  stat: z.string(),
  kind: z.enum(["counter", "value"]),
  recorded: z.number().describe("The count added (counter) or the value stored (value)."),
};
const askOutputShape = {
  answer: z.string(),
  intent: z.string().optional(),
  source: z.string().optional(),
  llm_used: z.boolean(),
  remaining_queries: z.number().optional(),
  data: z.array(z.record(z.string(), z.unknown())).describe("Rows EzStat used to answer; non-object rows are wrapped as { value }."),
};
const listStatsOutputShape = {
  count: z.number().int(),
  stats: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      description: z.string().optional(),
      last_updated: z.string().optional(),
    }),
  ),
};
const createAlertOutputShape = {
  id: z.string(),
  stat: z.string(),
  condition_type: z.string(),
  threshold: z.number(),
};
const listAlertsOutputShape = {
  count: z.number().int(),
  alerts: z.array(
    z.object({
      id: z.string(),
      stat: z.string().optional(),
      condition_type: z.string().optional(),
      threshold: z.number().optional(),
      channel: z.string().optional(),
      enabled: z.boolean(),
      last_triggered_at: z.string().optional(),
    }),
  ),
};
const deleteAlertOutputShape = { deleted: z.boolean(), id: z.string() };
const profileOutputShape = {
  id: z.string().min(1).describe("Opaque, stable identifier of the connected EzStat account."),
  name: z.string().optional(),
  nickname: z.string().optional(),
};

/** Per-tool OAuth scopes (names are configurable by the deployment). */
export interface AppsScopes {
  read: string;
  write: string;
}

export interface AppsDeps {
  /** Per-tool securitySchemes: tools advertise OAuth 2.0 with these scopes. */
  scopes?: AppsScopes;
  /** Resolve the profile of the credential on this request; enables the get_profile tool. */
  getProfile?: () => Promise<{ id: string; name?: string; nickname?: string }>;
  /** Register the show_stat_chart render tool and its UI resource. */
  ui?: ChartUiOptions | boolean;
}

export interface BuildServerDeps {
  client: EzStatClient;
  apps?: AppsDeps;
}

function securitySchemes(apps: AppsDeps | undefined, kind: "read" | "write"): Record<string, unknown> {
  if (!apps?.scopes) return {};
  return { securitySchemes: [{ type: "oauth2", scopes: [apps.scopes[kind]] }] };
}

function toolMeta(
  apps: AppsDeps | undefined,
  kind: "read" | "write",
  invoking: string,
  invoked: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...securitySchemes(apps, kind),
    "openai/toolInvocation/invoking": invoking,
    "openai/toolInvocation/invoked": invoked,
    ...extra,
  };
}

/** Drop null/undefined members (output schemas use optional fields, never null). */
export function omitNull(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

/** Evenly downsample to at most max points, always keeping the first and the last. */
export function downsample<T>(rows: T[], max: number): { rows: T[]; downsampled: boolean } {
  if (rows.length <= max) return { rows, downsampled: false };
  const out: T[] = [];
  const step = (rows.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) {
    const row = rows[Math.round(i * step)];
    if (row !== undefined) out.push(row);
  }
  return { rows: out, downsampled: true };
}

/** Shared by read_stat and show_stat_chart. */
export function statStructured(result: ReadStatResult): Record<string, unknown> {
  const ds = downsample(result.dataPoints, MAX_STRUCTURED_POINTS);
  return omitNull({
    name: result.name,
    type: result.type,
    description: result.description,
    summary: result.summary ? omitNull(result.summary) : null,
    point_count: result.dataPoints.length,
    points: ds.rows,
    downsampled: ds.downsampled,
  });
}

export function readStatText(result: ReadStatResult): string {
  const lines: string[] = [];
  lines.push("Stat: " + result.name + (result.type ? " (" + result.type + ")" : ""));
  if (result.description) lines.push("Description: " + result.description);
  if (result.summary) {
    const s = result.summary;
    lines.push(
      "Summary: count=" + (s.count ?? "n/a") + ", min=" + (s.min ?? "n/a") + ", max=" + (s.max ?? "n/a") +
        ", avg=" + (s.avg ?? "n/a") + ", sum=" + (s.sum ?? "n/a") + (s.truncated ? " (truncated)" : ""),
    );
  }
  lines.push("Points returned: " + result.dataPoints.length);
  if (result.dataPoints.length > 0) {
    const preview = result.dataPoints.slice(-10);
    lines.push("Last points (t=unix seconds, v=value):");
    for (const p of preview) {
      lines.push("  t=" + p.t + " v=" + p.v);
    }
    if (result.dataPoints.length > preview.length) {
      lines.push("  ... (" + (result.dataPoints.length - preview.length) + " earlier points omitted)");
    }
  }
  return lines.join("\n");
}

/**
 * Build the MCP server with all tools wired to the supplied EzStat client.
 * Pure factory: does NOT connect any transport (stdio and streamable HTTP both use it).
 */
export function buildServer(deps: BuildServerDeps): McpServer {
  const { client, apps } = deps;
  const server = new McpServer(
    {
      name: "ezstat",
      version: SERVER_VERSION,
    },
    {
      instructions:
        "EzStat lets an agent push and read production metrics. " +
        "Use track_metric to record a counter or gauge your code \"produced\". " +
        "Use list_stats to see what exists in this account. " +
        "Use read_stat for a structured recent-value/series/summary read of one stat. " +
        "Use ask_ezstat for natural-language questions over the account's metrics. " +
        "Use create_alert/list_alerts/delete_alert to get a webhook when a metric crosses a threshold, moves too fast, or goes quiet.",
    },
  );

  server.registerTool(
    "track_metric",
    {
      title: "Record a metric",
      description:
        "Record a metric point your app \"produced\". Use this whenever the surrounding code emits a counter or gauge, e.g. on a page view, a successful checkout, or a measured latency. Counters are +N (default +1), values are gauges (e.g. 42.5 ms). Writes data: calling it twice adds the count twice, so do not retry blindly.",
      inputSchema: trackMetricSchema,
      outputSchema: trackOutputShape,
      annotations: {
        title: "Record a metric",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: toolMeta(apps, "write", "Recording metric…", "Metric recorded"),
    },
    async (args) => {
      try {
        if (!STAT_NAME_PATTERN.test(args.stat)) {
          return errorResult(
            new Error("Stat name \"" + args.stat + "\" is invalid: only letters, numbers, underscores, hyphens, or dots are allowed."),
            "Invalid stat name",
          );
        }
        const input: TrackMetricInput = {
          stat: args.stat,
          count: args.count ?? null,
          value: args.value ?? null,
          timestamp: args.timestamp ?? null,
        };
        const result = await client.trackMetric(input);
        const text =
          result.kind === "counter"
            ? "Recorded counter \"" + args.stat + "\" (" + (args.count ?? 1) + ")."
            : "Recorded value \"" + args.stat + "\" = " + args.value + ".";
        const recorded = result.kind === "counter" ? (args.count ?? 1) : (args.value ?? 0);
        return okResult(text, { stat: args.stat, kind: result.kind, recorded });
      } catch (err) {
        return errorResult(err, "Failed to track metric");
      }
    },
  );

  server.registerTool(
    "ask_ezstat",
    {
      title: "Ask about your metrics",
      description:
        "Ask a natural-language question about the account's metrics. This is the agent-read path: send a question like \"what spiked yesterday?\" or \"compare signups vs cancellations last 7 days\" and EzStat returns a grounded answer plus the underlying data it used. Read-only; counts against the plan's question allowance.",
      inputSchema: askSchema,
      outputSchema: askOutputShape,
      annotations: { title: "Ask about your metrics", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: toolMeta(apps, "read", "Asking EzStat…", "Answer ready"),
    },
    async (args) => {
      try {
        const result = await client.ask(args.query);
        const dataBlock =
          result.data.length > 0
            ? "\n\nData (" + result.data.length + " rows):\n" + JSON.stringify(result.data, null, 2)
            : "";
        const meta: string[] = [];
        if (result.intent) meta.push("intent=" + result.intent);
        if (result.source) meta.push("source=" + result.source);
        if (result.llmUsed) meta.push("llm=on");
        if (result.remainingQueries !== null) meta.push("remaining=" + result.remainingQueries);
        const metaLine = meta.length > 0 ? "\n[" + meta.join(", ") + "]" : "";
        return okResult(result.answer + dataBlock + metaLine, omitNull({
          answer: result.answer,
          intent: result.intent,
          source: result.source,
          llm_used: result.llmUsed,
          remaining_queries: result.remainingQueries,
          data: result.data.map((row) => (row && typeof row === "object" && !Array.isArray(row) ? (row as Record<string, unknown>) : { value: row })),
        }));
      } catch (err) {
        return errorResult(err, "EzStat could not answer the question");
      }
    },
  );

  server.registerTool(
    "read_stat",
    {
      title: "Read one stat",
      description:
        "Read a single stat: latest value, recent series, and basic summary (count/min/max/avg/sum). Use this for a structured read of one metric; prefer ask_ezstat for free-form questions over many stats. Read-only.",
      inputSchema: readStatSchema,
      outputSchema: statOutputShape,
      annotations: { title: "Read one stat", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: toolMeta(apps, "read", "Reading stat…", "Stat read"),
    },
    async (args) => {
      try {
        const result = await client.readStat({ name: args.name, from: args.from, to: args.to });
        return okResult(readStatText(result), statStructured(result));
      } catch (err) {
        return errorResult(err, "Failed to read stat \"" + args.name + "\"");
      }
    },
  );

  server.registerTool(
    "list_stats",
    {
      title: "List stats",
      description:
        "List the account's metrics: names and types. Call this first when you don't know what stats exist in the account. Read-only.",
      inputSchema: listStatsSchema,
      outputSchema: listStatsOutputShape,
      annotations: { title: "List stats", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: toolMeta(apps, "read", "Listing stats…", "Stats listed"),
    },
    async (args) => {
      try {
        let stats = await client.listStats();
        if (args.type) {
          stats = stats.filter((s) => s.type === args.type);
        }
        const structured = {
          count: stats.length,
          stats: stats.map((s) => omitNull({
            name: s.name,
            type: s.type,
            description: s.description,
            last_updated: s.lastUpdated,
          })),
        };
        if (stats.length === 0) {
          return okResult(
            args.type
              ? "No stats of type \"" + args.type + "\" found in this account."
              : "No stats found in this account yet. Use track_metric to create one.",
            structured,
          );
        }
        const lines = stats.map((s) => {
          const desc = s.description ? " — " + s.description : "";
          return "- " + s.name + " (" + s.type + ")" + desc;
        });
        return okResult(stats.length + " stat" + (stats.length === 1 ? "" : "s") + ":\n" + lines.join("\n"), structured);
      } catch (err) {
        return errorResult(err, "Failed to list stats");
      }
    },
  );

  server.registerTool(
    "create_alert",
    {
      title: "Create an alert",
      description:
        "Create an alert on a stat: a webhook fires when the condition is met (above/below threshold, % change, heartbeat/missing data, sustained). Deliveries retry with backoff and carry a stable idempotency_key so receivers can dedup. The stat is referenced by NAME and must already exist. Sends future HTTP calls to the webhook URL you give, so only use a receiver the user named. Requires a plan that includes alerts.",
      inputSchema: createAlertSchema,
      outputSchema: createAlertOutputShape,
      annotations: { title: "Create an alert", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: toolMeta(apps, "write", "Creating alert…", "Alert created"),
    },
    async (args) => {
      try {
        const stats = await client.listStats();
        const match = stats.find((st) => st.name === args.stat);
        if (!match) {
          return errorResult(
            new Error("No stat named \"" + args.stat + "\" in this account. Use list_stats to see what exists."),
            "Unknown stat",
          );
        }
        // The API's create-alert body takes stat_name (not stat_id) and accepts
        // consecutive_required for the sustained condition. The schema is strict, so extra
        // top-level keys are 400s and the per-field defaults apply only when the optional
        // field is OMITTED (not sent as null).
        const body: Parameters<EzStatClient["createAlert"]>[0] = {
          stat_name: args.stat,
          condition_type: args.condition_type,
          threshold: args.threshold,
          channel: "webhook",
          channel_config: { webhook_url: args.webhook_url },
        };
        if (args.window_minutes !== undefined) body.window_minutes = args.window_minutes;
        if (args.consecutive_required !== undefined) body.consecutive_required = args.consecutive_required;
        if (args.cooldown_minutes !== undefined) body.cooldown_minutes = args.cooldown_minutes;
        const alert = await client.createAlert(body);
        return okResult(
          "Alert created (id " + alert.id + "): \"" + args.stat + "\" " + args.condition_type + " " + args.threshold + " -> webhook. It is evaluated about every 2 minutes.",
          { id: String(alert.id), stat: args.stat, condition_type: args.condition_type, threshold: args.threshold },
        );
      } catch (err) {
        return errorResult(err, "Failed to create alert");
      }
    },
  );

  server.registerTool(
    "list_alerts",
    {
      title: "List alerts",
      description: "List the account's alerts: id, stat, condition, channel, enabled, last trigger time. Read-only.",
      inputSchema: listAlertsSchema,
      outputSchema: listAlertsOutputShape,
      annotations: { title: "List alerts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: toolMeta(apps, "read", "Listing alerts…", "Alerts listed"),
    },
    async () => {
      try {
        const alerts = await client.listAlerts();
        const structured = {
          count: alerts.length,
          alerts: alerts.map((a) => omitNull({
            id: String(a.id),
            stat: a.stat_name ?? a.stat_id,
            condition_type: a.condition_type,
            threshold: typeof a.threshold === "number" ? a.threshold : undefined,
            channel: a.channel,
            enabled: a.enabled === true,
            last_triggered_at: a.last_triggered_at,
          })),
        };
        if (alerts.length === 0) return okResult("No alerts configured.", structured);
        const lines = alerts.map((a) =>
          a.id + " | " + (a.stat_name ?? a.stat_id ?? "?") + " | " + (a.condition_type ?? "?") + " " + (a.threshold ?? "") + " | " + (a.channel ?? "?") + " | " + (a.enabled ? "enabled" : "disabled") + " | last: " + (a.last_triggered_at ?? "never"),
        );
        return okResult("Alerts (" + alerts.length + "):\n" + lines.join("\n"), structured);
      } catch (err) {
        return errorResult(err, "Failed to list alerts");
      }
    },
  );

  server.registerTool(
    "delete_alert",
    {
      title: "Delete an alert",
      description:
        "Permanently delete an alert by id (see list_alerts). This cannot be undone; confirm with the user before calling it.",
      inputSchema: deleteAlertSchema,
      outputSchema: deleteAlertOutputShape,
      annotations: { title: "Delete an alert", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: toolMeta(apps, "write", "Deleting alert…", "Alert deleted"),
    },
    async (args) => {
      try {
        await client.deleteAlert(args.alert_id);
        return okResult("Alert " + args.alert_id + " deleted.", { deleted: true, id: args.alert_id });
      } catch (err) {
        return errorResult(err, "Failed to delete alert");
      }
    },
  );

  // ─── Optional apps extras (ChatGPT / MCP Apps hosts) ─────────────────────────

  if (apps?.getProfile) {
    const getProfile = apps.getProfile;
    server.registerTool(
      "get_profile",
      {
        title: "Show the connected account",
        description:
          "Return a stable, opaque identifier and display label for the EzStat account this connection is signed in to. Read-only; takes no arguments.",
        inputSchema: {},
        outputSchema: profileOutputShape,
        annotations: { title: "Show the connected account", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: { ...securitySchemes(apps, "read"), "openai/profile": true },
      },
      async () => {
        try {
          const p = await getProfile();
          const structured: Record<string, string> = { id: p.id };
          if (p.name) structured.name = p.name;
          if (p.nickname) structured.nickname = p.nickname;
          return okResult(JSON.stringify(structured), structured);
        } catch (err) {
          return errorResult(err, "Failed to read the connected account");
        }
      },
    );
  }

  if (apps?.ui) {
    registerChartUi(server, {
      options: apps.ui === true ? {} : apps.ui,
      meta: (invoking, invoked, extra) => toolMeta(apps, "read", invoking, invoked, extra),
      run: async (a: { name: string; from?: number; to?: number }) => {
        try {
          const result = await client.readStat({ name: a.name, from: a.from, to: a.to });
          const text =
            "Chart of " + result.name + ": " + result.dataPoints.length + " points" +
            (result.summary ? ", min " + (result.summary.min ?? "n/a") + ", max " + (result.summary.max ?? "n/a") + ", avg " + (result.summary.avg == null ? "n/a" : Math.round(result.summary.avg * 100) / 100) : "") +
            ".";
          return okResult(text, statStructured(result));
        } catch (err) {
          return errorResult(err, "Failed to chart stat \"" + a.name + "\"");
        }
      },
      readStatSchema,
      statOutputShape,
    });
  }

  return server;
}

/**
 * Turn an error into a structured MCP tool result. The MESSAGE is safe to relay
 * to the user; we never echo the API key or internal transport detail.
 */
function errorResult(err: unknown, prefix: string): CallToolResult {
  if (err instanceof Error && "shape" in err) {
    const shape = (err as { shape: { code: string; status: number; message: string } }).shape;
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: prefix + ": " + shape.message + " [code=" + shape.code + (shape.status ? ", http=" + shape.status : "") + "]",
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: prefix + ": " + message }],
  };
}

function okResult(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

/**
 * Build the MCP server: seven EzStat tools, two resources and three prompts.
 *
 * Tools:
 *   - track_metric  : record a metric point (WRITE).
 *   - ask_ezstat    : natural-language question about the account's metrics (read).
 *   - read_stat     : structured read of one stat (read).
 *   - list_stats    : list the account's stats (read).
 *   - create_alert  : create a webhook alert (WRITE).
 *   - list_alerts   : list the account's alerts (read).
 *   - delete_alert  : delete an alert (WRITE, destructive).
 *
 * Resources:
 *   - ezstat://stats            the account's stat list (JSON)
 *   - ezstat://stats/{name}     one stat's recent values, last 24 h (JSON)
 *
 * Prompts: chart_metric, set_alert, analyze_metrics.
 *
 * Every tool carries a title and all four annotation hints. Read tools are readOnlyHint: true.
 * Write tools are readOnlyHint: false; delete_alert is destructiveHint: true. Every tool that
 * returns data declares an outputSchema and returns matching structuredContent next to the
 * unchanged text content.
 *
 * Apps mode (hosted HTTP for the ChatGPT / Codex plugin directory, see docs/openai-apps.md) adds,
 * only when BuildServerDeps.apps is set: per-tool OAuth securitySchemes and status strings in _meta,
 * openWorldHint tuned to the plugin guidelines (bounded private account = false; create_alert, which
 * calls an arbitrary webhook, = true), a read-only get_profile tool and a show_stat_chart render
 * tool backed by an MCP Apps UI resource. Without apps nothing changes.
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// Schemas are passed as `any`: with @modelcontextprotocol/sdk >= 1.24 the registerTool generics hit
// TS2589 (type instantiation excessively deep). The SDK still validates inputs and outputs at runtime.
import { EzStatClient } from "./ezstat-client.js";
import type { TrackMetricInput } from "./ezstat-client.js";
import { registerChartUi, type ChartUiOptions } from "./apps/ui.js";

const STAT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Sentence appended to every write tool description (MCP is on every plan, within plan limits). */
export const FREE_WRITE_NOTE =
  "Writes data. Available on every plan, within plan limits.";
/** Sentence appended to every read tool description. */
export const FREE_READ_NOTE = "Read-only: does not change data. Available on every plan, within plan limits.";

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE_ADD: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const WRITE_DELETE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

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
    .describe("For `sustained`: number of consecutive evaluations the condition must hold before the alert fires. Omit (default 1) to fire on the first evaluation — equivalent to `above`."),
  webhook_url: z.string().url().max(500)
    .describe("Public HTTPS receiver for the alert payload (private/internal targets are refused). Email delivery is coming soon — webhook/Slack only for now."),
  cooldown_minutes: z.number().int().positive().max(10080).optional()
    .describe("Minimum minutes between repeat fires (default 60)."),
};

const deleteAlertSchema = {
  alert_id: z.string().min(1).describe("Alert id (as shown by list_alerts)."),
};

// ─── Output schemas (structuredContent) ──────────────────────────────────────

const nullableNumber = z.number().nullable();

const trackMetricOutput = {
  ok: z.literal(true),
  stat: z.string(),
  kind: z.enum(["counter", "value"]),
  count: z.number().optional().describe("Counter increment applied (counters only)."),
  value: z.number().optional().describe("Gauge value recorded (values only)."),
  timestamp: z.number().optional().describe("Back-dated Unix-seconds timestamp, when one was given."),
};

const askOutput = {
  answer: z.string(),
  intent: z.string().nullable(),
  source: z.string().nullable(),
  llm_used: z.boolean(),
  remaining_queries: z.number().nullable(),
  data: z.array(z.unknown()).describe("Rows the answer is grounded in."),
};

const pointSchema = z.object({ t: z.number().describe("Unix seconds."), v: z.number() });
const summarySchema = z
  .object({
    count: nullableNumber,
    min: nullableNumber,
    max: nullableNumber,
    avg: nullableNumber,
    sum: nullableNumber,
    truncated: z.boolean(),
  })
  .nullable();

const readStatOutput = {
  name: z.string(),
  type: z.string().nullable(),
  description: z.string().nullable(),
  points_returned: z.number().int(),
  data_points: z.array(pointSchema),
  summary: summarySchema,
};

const statSchema = z.object({
  id: z.string().nullable(),
  name: z.string(),
  type: z.string(),
  description: z.string().nullable(),
  last_updated: z.string().nullable(),
});

const listStatsOutput = {
  count: z.number().int(),
  type_filter: z.enum(["counter", "value"]).nullable(),
  stats: z.array(statSchema),
};

// Declared alert fields only. Real API rows can carry nulls and extra columns
// (window_minutes, cooldown_minutes, channel_config, ...), so rows are mapped through
// normalizeAlert() before they go into structuredContent.
const alertSchema = z.object({
  id: z.string(),
  stat_id: z.string().nullable(),
  stat_name: z.string().nullable(),
  condition_type: z.string().nullable(),
  threshold: z.number().nullable(),
  channel: z.string().nullable(),
  enabled: z.boolean().nullable(),
  last_triggered_at: z.string().nullable(),
});

function normalizeAlert(a: unknown): Record<string, unknown> {
  const r = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    id: typeof r.id === "string" ? r.id : String(r.id ?? ""),
    stat_id: str(r.stat_id),
    stat_name: str(r.stat_name),
    condition_type: str(r.condition_type),
    threshold: typeof r.threshold === "number" && Number.isFinite(r.threshold) ? r.threshold : null,
    channel: str(r.channel),
    enabled: typeof r.enabled === "boolean" ? r.enabled : null,
    last_triggered_at: str(r.last_triggered_at),
  };
}

const createAlertOutput = {
  alert: alertSchema,
  stat: z.string(),
  condition_type: z.string(),
  threshold: z.number(),
};

const listAlertsOutput = {
  count: z.number().int(),
  alerts: z.array(alertSchema),
};

const deleteAlertOutput = {
  alert_id: z.string(),
  deleted: z.literal(true),
};

// ─── Apps mode (ChatGPT / Codex plugin directory) ─────────────────────────────

/** Cap on points returned in structuredContent by show_stat_chart (first and last always kept). */
export const MAX_STRUCTURED_POINTS = 1000;

const chartPointShape = z.object({ t: z.number().describe("Unix seconds"), v: z.number() });
// Optional (absent) instead of nullable: a single-type JSON Schema is the most portable dialect.
const chartSummaryShape = z
  .object({
    count: z.number().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    avg: z.number().optional(),
    sum: z.number().optional(),
    truncated: z.boolean().optional(),
  })
  .optional();

const chartOutputShape = {
  name: z.string(),
  type: z.string().optional(),
  description: z.string().optional(),
  summary: chartSummaryShape,
  point_count: z.number().int().describe("Number of points the API returned for the range."),
  points: z.array(chartPointShape).describe("The series (evenly downsampled when above " + MAX_STRUCTURED_POINTS + " points)."),
  downsampled: z.boolean(),
};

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

/** Apps-mode metadata per core tool: scope kind, ChatGPT status strings (<= 64 chars), openWorldHint. */
export const APPS_TOOL_META: Record<(typeof TOOL_NAMES)[number], { kind: "read" | "write"; invoking: string; invoked: string; openWorld: boolean }> = {
  track_metric: { kind: "write", invoking: "Recording metric…", invoked: "Metric recorded", openWorld: false },
  ask_ezstat: { kind: "read", invoking: "Asking EzStat…", invoked: "Answer ready", openWorld: false },
  read_stat: { kind: "read", invoking: "Reading stat…", invoked: "Stat read", openWorld: false },
  list_stats: { kind: "read", invoking: "Listing stats…", invoked: "Stats listed", openWorld: false },
  create_alert: { kind: "write", invoking: "Creating alert…", invoked: "Alert created", openWorld: true },
  list_alerts: { kind: "read", invoking: "Listing alerts…", invoked: "Alerts listed", openWorld: false },
  delete_alert: { kind: "write", invoking: "Deleting alert…", invoked: "Alert deleted", openWorld: false },
};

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

/** Drop null/undefined members (chart output schema uses optional fields, never null). */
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

/** structuredContent of show_stat_chart (the widget reads these fields). */
export function chartStructured(result: Awaited<ReturnType<EzStatClient["readStat"]>>): Record<string, unknown> {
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

export interface BuildServerDeps {
  client: EzStatClient;
  /**
   * A30 (agent-first): narrow what this connection exposes. readonly drops every tool whose
   * readOnlyHint is false; tools keeps only the named tools. Both are applied together. This is
   * least-privilege for the agent's context; the API key's own scope (A9) is what the server
   * enforces.
   */
  toolFilter?: ToolFilter;
  /** Apps mode extras (hosted endpoint for the ChatGPT / Codex plugin directory). Off when absent. */
  apps?: AppsDeps;
}

export interface ToolFilter {
  readonly?: boolean;
  tools?: readonly string[];
}

export const TOOL_NAMES = [
  "track_metric",
  "ask_ezstat",
  "read_stat",
  "list_stats",
  "create_alert",
  "list_alerts",
  "delete_alert",
] as const;

/** readOnlyHint per tool, as registered below (kept in sync by tests/a30-tool-filter.test.ts). */
export const TOOL_READ_ONLY: Record<(typeof TOOL_NAMES)[number], boolean> = {
  track_metric: false,
  ask_ezstat: true,
  read_stat: true,
  list_stats: true,
  create_alert: false,
  list_alerts: true,
  delete_alert: false,
};

export function toolAllowed(name: string, annotations: ToolAnnotations | undefined, filter: ToolFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.readonly && annotations?.readOnlyHint !== true) return false;
  if (filter.tools && !filter.tools.includes(name)) return false;
  return true;
}

export function buildServer(deps: BuildServerDeps): McpServer {
  const { client, toolFilter, apps } = deps;
  const server = new McpServer(
    {
      name: "ezstat",
      version: "0.8.1",
    },
    {
      instructions:
        "EzStat lets an agent push and read production metrics. " +
        "Use `track_metric` to record a counter or gauge your code \"produced\". " +
        "Use `list_stats` to see what exists in this account. " +
        "Use `read_stat` for a structured recent-value/series/summary read of one stat. " +
        "Use `ask_ezstat` for natural-language questions over the account's metrics. " +
        "Use `create_alert`/`list_alerts`/`delete_alert` to get a webhook when a metric crosses a threshold, moves too fast, or goes quiet. " +
        "Plans: MCP is on every plan, within plan limits; the tools, resources and prompts are the same on each plan. " +
        "Resources: ezstat://stats (stat list) and ezstat://stats/{name} (recent values). Prompts: chart_metric, set_alert, analyze_metrics.",
    },
  );

  // A30: tools outside the connection's filter are never registered (absent from tools/list,
  // and a direct tools/call gets the SDK's unknown-tool error).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Apps mode: add per-tool securitySchemes / status strings to _meta and set openWorldHint per
  // the plugin guidelines. Without apps the config is registered exactly as written below.
  const withApps = (name: string, config: any): any => {
    const m = apps ? APPS_TOOL_META[name as keyof typeof APPS_TOOL_META] : undefined;
    if (!m) return config;
    return {
      ...config,
      annotations: { ...config.annotations, openWorldHint: m.openWorld },
      _meta: { ...(config._meta ?? {}), ...toolMeta(apps, m.kind, m.invoking, m.invoked) },
    };
  };
  const register = ((name: string, config: any, cb: any) =>
    toolAllowed(name, config?.annotations, toolFilter) ? server.registerTool(name, withApps(name, config), cb) : undefined) as typeof server.registerTool;

  register(
    "track_metric",
    {
      title: "Track metric",
      description:
        "Record a metric point your app \"produced\". Use this whenever the surrounding code emits a counter or gauge — e.g. on a page view, a successful checkout, or a measured latency. Counters are +N (default +1), values are gauges (e.g. 42.5 ms). " +
        FREE_WRITE_NOTE,
      inputSchema: trackMetricSchema as any,
      outputSchema: trackMetricOutput as any,
      annotations: { title: "Track metric", ...WRITE_ADD },
    },
    async (args: any) => {
      try {
        if (!STAT_NAME_PATTERN.test(args.stat)) {
          return errorResult(
            new Error(`Stat name \"${args.stat}\" is invalid: only letters, numbers, underscores, hyphens, or dots are allowed.`),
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
            ? `Recorded counter \"${args.stat}\" (${args.count ?? 1}).`
            : `Recorded value \"${args.stat}\" = ${args.value}.`;
        const structured: Record<string, unknown> = { ok: true, stat: args.stat, kind: result.kind };
        if (result.kind === "counter") structured.count = args.count ?? 1;
        else if (args.value !== undefined) structured.value = args.value;
        if (args.timestamp !== undefined) structured.timestamp = args.timestamp;
        return okResult(text, structured);
      } catch (err) {
        return errorResult(err, "Failed to track metric");
      }
    },
  );

  register(
    "ask_ezstat",
    {
      title: "Ask EzStat",
      description:
        "Ask a natural-language question about the account's metrics. This is the agent-read path: send a question like \"what spiked yesterday?\" or \"compare signups vs cancellations last 7 days\" and EzStat returns a grounded answer plus the underlying data it used. " +
        FREE_READ_NOTE,
      inputSchema: askSchema as any,
      outputSchema: askOutput as any,
      annotations: { title: "Ask EzStat", ...READ },
    },
    async (args: any) => {
      try {
        const result = await client.ask(args.query);
        const dataBlock =
          result.data.length > 0
            ? `\n\nData (${result.data.length} rows):\n${JSON.stringify(result.data, null, 2)}`
            : "";
        const meta: string[] = [];
        if (result.intent) meta.push(`intent=${result.intent}`);
        if (result.source) meta.push(`source=${result.source}`);
        if (result.llmUsed) meta.push("llm=on");
        if (result.remainingQueries !== null) meta.push(`remaining=${result.remainingQueries}`);
        const metaLine = meta.length > 0 ? `\n[${meta.join(", ")}]` : "";
        return okResult(`${result.answer}${dataBlock}${metaLine}`, {
          answer: result.answer,
          intent: result.intent,
          source: result.source,
          llm_used: result.llmUsed,
          remaining_queries: result.remainingQueries,
          data: result.data,
        });
      } catch (err) {
        return errorResult(err, "EzStat could not answer the question");
      }
    },
  );

  register(
    "read_stat",
    {
      title: "Read stat",
      description:
        "Read a single stat: latest value, recent series, and basic summary (count/min/max/avg/sum). Use this for a structured read of one metric — prefer `ask_ezstat` for free-form questions over many stats. " +
        FREE_READ_NOTE,
      inputSchema: readStatSchema as any,
      outputSchema: readStatOutput as any,
      annotations: { title: "Read stat", ...READ },
    },
    async (args: any) => {
      try {
        const result = await client.readStat({ name: args.name, from: args.from, to: args.to });
        return okResult(formatReadStat(result), readStatStructured(result));
      } catch (err) {
        return errorResult(err, `Failed to read stat \"${args.name}\"`);
      }
    },
  );

  register(
    "list_stats",
    {
      title: "List stats",
      description:
        "List the account's metrics — names and types. Call this first when you don't know what stats exist in the account. " +
        FREE_READ_NOTE,
      inputSchema: listStatsSchema as any,
      outputSchema: listStatsOutput as any,
      annotations: { title: "List stats", ...READ },
    },
    async (args: any) => {
      try {
        let stats = await client.listStats();
        if (args.type) {
          stats = stats.filter((s) => s.type === args.type);
        }
        const structured = {
          count: stats.length,
          type_filter: args.type ?? null,
          stats: stats.map((s) => ({
            id: s.id,
            name: s.name,
            type: s.type,
            description: s.description,
            last_updated: s.lastUpdated,
          })),
        };
        if (stats.length === 0) {
          return okResult(
            args.type
              ? `No stats of type \"${args.type}\" found in this account.`
              : "No stats found in this account yet. Use `track_metric` to create one.",
            structured,
          );
        }
        const lines = stats.map((s) => {
          const desc = s.description ? ` — ${s.description}` : "";
          return `- ${s.name} (${s.type})${desc}`;
        });
        return okResult(`${stats.length} stat${stats.length === 1 ? "" : "s"}:\n${lines.join("\n")}`, structured);
      } catch (err) {
        return errorResult(err, "Failed to list stats");
      }
    },
  );

  register(
    "create_alert",
    {
      title: "Create alert",
      description:
        "Create an alert on a stat: webhook fires when the condition is met (above/below threshold, % change, heartbeat/missing data, sustained). Deliveries retry with backoff and carry a stable idempotency_key so receivers can dedup. The stat is referenced by NAME; it must already exist. " +
        FREE_WRITE_NOTE,
      inputSchema: createAlertSchema as any,
      outputSchema: createAlertOutput as any,
      annotations: { title: "Create alert", ...WRITE_ADD },
    },
    async (args: any) => {
      try {
        const stats = await client.listStats();
        const match = stats.find((st) => st.name === args.stat);
        if (!match) {
          return errorResult(
            new Error(`No stat named "${args.stat}" in this account. Use list_stats to see what exists.`),
            "Unknown stat",
          );
        }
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
          `Alert created (id ${alert.id}): "${args.stat}" ${args.condition_type} ${args.threshold} -> webhook. It is evaluated about every 2 minutes.`,
          { alert: normalizeAlert(alert), stat: args.stat, condition_type: args.condition_type, threshold: args.threshold },
        );
      } catch (err) {
        return errorResult(err, "Failed to create alert");
      }
    },
  );

  register(
    "list_alerts",
    {
      title: "List alerts",
      description:
        "List the account's alerts: id, stat, condition, channel, enabled, last trigger time. " + FREE_READ_NOTE,
      outputSchema: listAlertsOutput as any,
      annotations: { title: "List alerts", ...READ },
    },
    async () => {
      try {
        const alerts = await client.listAlerts();
        const structured = { count: alerts.length, alerts: alerts.map(normalizeAlert) };
        if (alerts.length === 0) return okResult("No alerts configured.", structured);
        const lines = alerts.map(
          (a) =>
            `${a.id} | ${a.stat_name ?? a.stat_id ?? "?"} | ${a.condition_type ?? "?"} ${a.threshold ?? ""} | ${a.channel ?? "?"} | ${a.enabled ? "enabled" : "disabled"} | last: ${a.last_triggered_at ?? "never"}`,
        );
        return okResult(`Alerts (${alerts.length}):\n${lines.join("\n")}`, structured);
      } catch (err) {
        return errorResult(err, "Failed to list alerts");
      }
    },
  );

  register(
    "delete_alert",
    {
      title: "Delete alert",
      description: "Delete an alert by id (see list_alerts). " + FREE_WRITE_NOTE,
      inputSchema: deleteAlertSchema as any,
      outputSchema: deleteAlertOutput as any,
      annotations: { title: "Delete alert", ...WRITE_DELETE },
    },
    async (args: any) => {
      try {
        await client.deleteAlert(args.alert_id);
        return okResult(`Alert ${args.alert_id} deleted.`, { alert_id: args.alert_id, deleted: true });
      } catch (err) {
        return errorResult(err, "Failed to delete alert");
      }
    },
  );

  // ─── Resources (read-only) ─────────────────────────────────────────────────

  server.registerResource(
    "stats",
    "ezstat://stats",
    {
      title: "EzStat stat list",
      description: "The account's stats (names, types, descriptions) as JSON. Read-only: available on every plan, within plan limits.",
      mimeType: "application/json",
      annotations: { audience: ["assistant"], priority: 0.8 },
    },
    async (uri) => {
      const stats = await client.listStats();
      const body = {
        count: stats.length,
        stats: stats.map((s) => ({ name: s.name, type: s.type, description: s.description, last_updated: s.lastUpdated })),
      };
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
    },
  );

  server.registerResource(
    "stat",
    new ResourceTemplate("ezstat://stats/{name}", {
      list: async () => {
        let stats: Awaited<ReturnType<EzStatClient["listStats"]>>;
        try {
          stats = await client.listStats();
        } catch {
          // Keyless discovery (e.g. hosted endpoint without a key) must still list resources.
          return { resources: [] };
        }
        return {
          resources: stats
            .filter((s) => STAT_NAME_PATTERN.test(s.name))
            .map((s) => ({
              uri: `ezstat://stats/${encodeURIComponent(s.name)}`,
              name: `stat:${s.name}`,
              title: `Stat ${s.name}`,
              description: `Recent values of ${s.name} (last 24 hours)`,
              mimeType: "application/json",
            })),
        };
      },
    }),
    {
      title: "EzStat stat recent values",
      description: "One stat's recent values, series and summary for the last 24 hours, as JSON. Read-only: available on every plan, within plan limits.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const raw = Array.isArray(variables.name) ? variables.name[0] : variables.name;
      const name = decodeURIComponent(raw ?? "");
      if (!STAT_NAME_PATTERN.test(name)) {
        throw new Error(`Invalid stat name in resource URI: only letters, numbers, underscores, hyphens, or dots are allowed.`);
      }
      const result = await client.readStat({ name });
      return {
        contents: [
          { uri: uri.href, mimeType: "application/json", text: JSON.stringify(readStatStructured(result), null, 2) },
        ],
      };
    },
  );

  // ─── Prompts ───────────────────────────────────────────────────────────────

  server.registerPrompt(
    "chart_metric",
    {
      title: "Chart my metric",
      description: "Read one stat's recent values and describe its trend (works on every plan, including Free).",
      argsSchema: ({
        stat: z.string().describe("Stat name to chart (see list_stats)."),
        window: z.string().optional().describe("Time window, e.g. \"last 24 hours\" or \"last 7 days\". Default: last 24 hours."),
      }) as any,
    },
    (args: any) => { const { stat, window } = args; return ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Chart my metric "${stat}" for ${window ?? "the last 24 hours"}. ` +
              `Call read_stat for "${stat}" (or read the resource ezstat://stats/${encodeURIComponent(stat)}), then show a compact text chart or table of the series ` +
              `and summarise latest, min, max and average from the summary. Use only the returned numbers.`,
          },
        },
      ],
    });}
  );

  server.registerPrompt(
    "set_alert",
    {
      title: "Set an alert",
      description:
        "Plan and create a webhook alert on a stat. Creating an alert is a write and follows your plan's alert limits.",
      argsSchema: ({
        stat: z.string().describe("Stat name to alert on."),
        condition: z.string().optional().describe("What should trigger the alert, e.g. \"goes above 500\" or \"stops reporting for 15 minutes\"."),
        webhook_url: z.string().optional().describe("Public HTTPS webhook URL that receives the alert."),
      }) as any,
    },
    (args: any) => { const { stat, condition, webhook_url } = args; return ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Set an alert on my metric "${stat}"${condition ? ` that fires when it ${condition}` : ""}. ` +
              `First call read_stat for "${stat}" to see its recent range, then propose condition_type, threshold and window. ` +
              `Confirm the proposal with me, then call create_alert with webhook_url ${webhook_url ?? "<ask me for a public HTTPS webhook URL>"}. ` +
              `If create_alert returns an error, show me the message and tell me the alternative it suggests (for example managing alerts on the EzStat dashboard).`,
          },
        },
      ],
    });}
  );

  server.registerPrompt(
    "analyze_metrics",
    {
      title: "Analyse my metrics",
      description: "List the account's stats and answer a question about them (works on every plan, including Free).",
      argsSchema: ({
        question: z.string().optional().describe("Optional question, e.g. \"what changed this week?\"."),
      }) as any,
    },
    (args: any) => { const { question } = args; return ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Look at my EzStat metrics. Call list_stats first. ` +
              (question ? `Then answer: ${question} ` : "Then point out anything unusual in the most active stats. ") +
              `Use ask_ezstat or read_stat for the numbers, and quote only values the tools returned.`,
          },
        },
      ],
    });}
  );

  // ─── Apps mode extras (ChatGPT / MCP Apps hosts) ─────────────────────────────
  const READ_ONLY_TOOL = { readOnlyHint: true } as const;

  if (apps?.getProfile && toolAllowed("get_profile", READ_ONLY_TOOL, toolFilter)) {
    const getProfile = apps.getProfile;
    server.registerTool(
      "get_profile",
      {
        title: "Show the connected account",
        description:
          "Return a stable, opaque identifier and display label for the EzStat account this connection is signed in to. Read-only; takes no arguments.",
        inputSchema: {},
        outputSchema: profileOutputShape as any,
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

  if (apps?.ui && toolAllowed("show_stat_chart", READ_ONLY_TOOL, toolFilter)) {
    registerChartUi(server, {
      options: apps.ui === true ? {} : apps.ui,
      meta: (invoking, invoked, extra) => toolMeta(apps, "read", invoking, invoked, extra),
      run: async (a: { name: string; from?: number; to?: number }) => {
        try {
          const result = await client.readStat({ name: a.name, from: a.from, to: a.to });
          const avg = result.summary?.avg;
          const text =
            "Chart of " + result.name + ": " + result.dataPoints.length + " points" +
            (result.summary
              ? ", min " + (result.summary.min ?? "n/a") + ", max " + (result.summary.max ?? "n/a") +
                ", avg " + (avg == null ? "n/a" : Math.round(avg * 100) / 100)
              : "") +
            ".";
          return okResult(text, chartStructured(result));
        } catch (err) {
          return errorResult(err, "Failed to chart stat \"" + a.name + "\"");
        }
      },
      readStatSchema,
      statOutputShape: chartOutputShape,
    });
  }

  return server;
}

type ReadStatLike = Awaited<ReturnType<EzStatClient["readStat"]>>;

function readStatStructured(result: ReadStatLike): Record<string, unknown> {
  return {
    name: result.name,
    type: result.type,
    description: result.description,
    points_returned: result.dataPoints.length,
    data_points: result.dataPoints.map((p) => ({ t: p.t, v: p.v })),
    summary: result.summary
      ? {
          count: result.summary.count,
          min: result.summary.min,
          max: result.summary.max,
          avg: result.summary.avg,
          sum: result.summary.sum,
          truncated: result.summary.truncated,
        }
      : null,
  };
}

function formatReadStat(result: ReadStatLike): string {
  const lines: string[] = [];
  lines.push(`Stat: ${result.name}${result.type ? ` (${result.type})` : ""}`);
  if (result.description) lines.push(`Description: ${result.description}`);
  if (result.summary) {
    const s = result.summary;
    lines.push(
      `Summary: count=${s.count ?? "n/a"}, min=${s.min ?? "n/a"}, max=${s.max ?? "n/a"}, avg=${s.avg ?? "n/a"}, sum=${s.sum ?? "n/a"}${s.truncated ? " (truncated)" : ""}`,
    );
  }
  lines.push(`Points returned: ${result.dataPoints.length}`);
  if (result.dataPoints.length > 0) {
    const preview = result.dataPoints.slice(-10);
    lines.push("Last points (t=unix seconds, v=value):");
    for (const p of preview) {
      lines.push(`  t=${p.t} v=${p.v}`);
    }
    if (result.dataPoints.length > preview.length) {
      lines.push(`  ... (${result.dataPoints.length - preview.length} earlier points omitted)`);
    }
  }
  return lines.join("\n");
}

/**
 * Turn an error into a structured MCP tool result. The MESSAGE is safe to relay
 * to the user; we never echo the API key or internal transport detail.
 */
function errorResult(err: unknown, prefix: string): CallToolResult {
  if (err instanceof Error && "shape" in err) {
    const shape = (err as { shape: { code: string; status: number; message: string; fix?: string; retryable?: boolean } }).shape;
    const fix = shape.fix ? ` Fix: ${shape.fix}` : "";
    const retry = shape.retryable === undefined ? "" : `, retryable=${shape.retryable}`;
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${prefix}: ${shape.message} [code=${shape.code}${shape.status ? `, http=${shape.status}` : ""}${retry}]${fix}`,
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `${prefix}: ${message}`,
      },
    ],
  };
}

function okResult(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return structuredContent
    ? { content: [{ type: "text", text }], structuredContent }
    : { content: [{ type: "text", text }] };
}

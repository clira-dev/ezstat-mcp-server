// EzStat as plain function tools in the OpenAI Agents SDK (JavaScript).
//
// Use this when OpenAI cannot reach an MCP server from where your agent runs, or when you want to
// enforce your own limits. Your process calls the EzStat HTTP API; the key stays in your process.
//
//   npm install
//   export OPENAI_API_KEY=... EZSTAT_API_KEY=...
//   node agents-function-tool.mjs "Count one deploy, then show the deploy count for the last day."
import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";

const API = process.env.EZSTAT_API_URL ?? "https://api.ezstat.dev";
const KEY = process.env.EZSTAT_API_KEY;
if (!KEY) throw new Error("Set EZSTAT_API_KEY");

const trackMetric = tool({
  name: "track_metric",
  description: "Record a counter increment for an EzStat stat (created on first use). Writes data.",
  parameters: z.object({
    stat: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Stat name"),
    count: z.number().int().positive().max(1_000_000).default(1).describe("How much to add"),
  }),
  needsApproval: true, // writes data: ask a human first
  async execute({ stat, count }) {
    const res = await fetch(API + "/api/ez", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ezkey: KEY, stat, count }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? "recorded" : "failed with HTTP " + res.status;
  },
});

const readStat = tool({
  name: "read_stat",
  description: "Read one stat's series and summary for the last N hours. Read-only.",
  parameters: z.object({
    name: z.string().min(1).max(128).describe("Exact stat name"),
    hours: z.number().int().min(1).max(720).default(24).describe("Look-back window in hours"),
  }),
  async execute({ name, hours }) {
    const to = new Date();
    const from = new Date(to.getTime() - hours * 3600_000);
    const url = API + "/api/v1/stats/" + encodeURIComponent(name) + "?from=" + from.toISOString() + "&to=" + to.toISOString();
    const res = await fetch(url, { headers: { authorization: "Bearer " + KEY }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return "failed with HTTP " + res.status;
    const body = await res.json();
    return JSON.stringify({ name: body.name, type: body.type, summary: body.summary, last_points: (body.data ?? []).slice(-10) });
  },
});

const agent = new Agent({
  name: "Metrics assistant",
  instructions: "Record and read EzStat metrics with the tools. Quote tool results; never invent numbers.",
  tools: [trackMetric, readStat],
});

const result = await run(agent, process.argv.slice(2).join(" ") || "Show me the latest value of api.latency_ms.");
// track_metric needs approval; a real app resolves result.interruptions (see the Agents SDK
// human-in-the-loop guide). This script only reports what is pending.
for (const item of result.interruptions ?? []) console.log("Approval needed for: " + ("name" in item.rawItem ? item.rawItem.name : "tool call"));
console.log(result.finalOutput);

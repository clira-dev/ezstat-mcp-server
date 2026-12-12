// EzStat as a hosted MCP tool in the OpenAI Agents SDK (JavaScript).
//
//   npm install
//   export OPENAI_API_KEY=... EZSTAT_API_KEY=...
//   node agents-hosted-mcp.mjs "How many signups did we get this week?"
import { Agent, hostedMcpTool, run } from "@openai/agents";

const agent = new Agent({
  name: "Metrics analyst",
  instructions:
    "You answer questions about the user's product metrics with the EzStat tools. " +
    "Call list_stats first when you do not know the exact stat name. " +
    "Quote numbers from tool results; never invent values.",
  tools: [
    hostedMcpTool({
      serverLabel: "ezstat",
      serverUrl: process.env.EZSTAT_MCP_URL ?? "https://mcp.ezstat.dev",
      authorization: process.env.EZSTAT_API_KEY,
      allowedTools: ["list_stats", "read_stat", "ask_ezstat", "list_alerts"],
      requireApproval: "never",
    }),
  ],
});

const question = process.argv.slice(2).join(" ") || "Which stat moved the most in the last day?";
const result = await run(agent, question);
console.log(result.finalOutput);

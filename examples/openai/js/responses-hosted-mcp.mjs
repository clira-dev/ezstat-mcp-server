// EzStat as a hosted MCP tool in the OpenAI Responses API (JavaScript).
//
//   npm install
//   export OPENAI_API_KEY=... EZSTAT_API_KEY=...
//   node responses-hosted-mcp.mjs "Which of my stats changed the most today?"
//
// EZSTAT_ALLOW_WRITES=1 also exposes track_metric / create_alert / delete_alert; those always ask
// for approval, which this script answers interactively.
import OpenAI from "openai";
import readline from "node:readline/promises";

const MODEL = process.env.OPENAI_MODEL ?? "gpt-6.3-astra"; // any model that supports hosted MCP
const READ_TOOLS = ["list_stats", "read_stat", "ask_ezstat", "list_alerts"];
const WRITE_TOOLS = ["track_metric", "create_alert", "delete_alert"];
const allowWrites = process.env.EZSTAT_ALLOW_WRITES === "1";

/** @type {import("openai/resources/responses/responses").Tool} */
const ezstat = {
  type: "mcp",
  server_label: "ezstat",
  server_description: "Read and record the user's EzStat metrics and manage their alerts.",
  server_url: process.env.EZSTAT_MCP_URL ?? "https://mcp.ezstat.dev",
  authorization: process.env.EZSTAT_API_KEY, // sent as the MCP bearer credential, not in the prompt
  allowed_tools: allowWrites ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS,
  require_approval: { never: { tool_names: READ_TOOLS } }, // reads run freely, writes ask
};

const client = new OpenAI();
const prompt = process.argv.slice(2).join(" ") || "List my stats and tell me which one changed most in the last 24 hours.";

let response = await client.responses.create({ model: MODEL, tools: [ezstat], input: prompt });

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
try {
  for (;;) {
    const pending = response.output.filter((item) => item.type === "mcp_approval_request");
    if (pending.length === 0) break;
    /** @type {import("openai/resources/responses/responses").ResponseInputItem[]} */
    const answers = [];
    for (const req of pending) {
      console.log("\nEzStat wants to call " + req.name + " with " + req.arguments);
      const ok = (await rl.question("Approve? [y/N] ")).trim().toLowerCase() === "y";
      answers.push({ type: "mcp_approval_response", approval_request_id: req.id, approve: ok });
    }
    response = await client.responses.create({ model: MODEL, tools: [ezstat], previous_response_id: response.id, input: answers });
  }
} finally {
  rl.close();
}
console.log(response.output_text);

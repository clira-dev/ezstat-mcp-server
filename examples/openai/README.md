# EzStat with OpenAI: Responses API and Agents SDK

Two ways to give an OpenAI agent EzStat, in Python and JavaScript:

| File | Pattern | Who calls EzStat |
| --- | --- | --- |
| python/responses_hosted_mcp.py, js/responses-hosted-mcp.mjs | Responses API, hosted MCP tool | OpenAI's servers, through https://mcp.ezstat.dev |
| python/agents_hosted_mcp.py, js/agents-hosted-mcp.mjs | Agents SDK, hosted MCP tool | OpenAI's servers (same, wrapped in an Agent) |
| python/agents_function_tool.py, js/agents-function-tool.mjs | Agents SDK, function tools | Your process, straight to api.ezstat.dev |

Pick **hosted MCP** when the agent can use a public endpoint and you want all seven EzStat tools with
no glue code. Pick **function tools** when the agent runs where OpenAI cannot reach an MCP server,
or when you want to enforce your own limits, approvals or logging.

## Run

~~~bash
export OPENAI_API_KEY=...      # your OpenAI key
export EZSTAT_API_KEY=...      # your EzStat key, from https://ezstat.dev

# Python
cd python && pip install -r requirements.txt && python agents_hosted_mcp.py "Which stat moved most today?"

# JavaScript
cd js && npm install && node agents-hosted-mcp.mjs "Which stat moved most today?"
~~~

Set OPENAI_MODEL to any model that supports hosted MCP in the Responses API (the examples default to
the model named in OpenAI's MCP guide at the time of writing).

## Notes

- **Keys.** Your EzStat key goes in the MCP bearer credential (hosted MCP) or an HTTP header
  (function tools), never in the prompt. The scripts read it from the environment and never print it.
- **Least privilege.** The hosted examples import only the read tools (allowed_tools). Writes are an
  explicit opt-in (EZSTAT_ALLOW_WRITES=1) and always ask for approval.
- **Approvals.** Hosted MCP: answer each mcp_approval_request with an mcp_approval_response (the
  Responses scripts show the loop). Function tools: needs_approval / needsApproval pauses the run.
- **Plans.** Alerts need a plan that includes them; the Free plan reads and records within its limits.
- **ChatGPT app.** A ChatGPT app built on the same tools lives in this repo; see docs/openai-apps.md.

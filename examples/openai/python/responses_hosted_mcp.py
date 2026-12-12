"""EzStat as a hosted MCP tool in the OpenAI Responses API.

OpenAI's servers connect to https://mcp.ezstat.dev for you (the endpoint must be public), list the
EzStat tools and call them on the model's behalf. Your EzStat API key is sent as the MCP bearer
credential through the "authorization" field; it is never part of the prompt.

Run (read-only questions, no approvals needed):
    export OPENAI_API_KEY=...        # your OpenAI key
    export EZSTAT_API_KEY=...        # your EzStat key (a loadtest-* key is fine for a trial)
    python responses_hosted_mcp.py "Which of my stats changed the most today?"

Set EZSTAT_ALLOW_WRITES=1 to also expose track_metric / create_alert / delete_alert. Those always
ask for approval: this script prints the request and waits for you to type y.
"""

import os
import sys

from openai import OpenAI

MODEL = os.environ.get("OPENAI_MODEL", "gpt-6.3-astra")  # any model that supports hosted MCP
SERVER_URL = os.environ.get("EZSTAT_MCP_URL", "https://mcp.ezstat.dev")

READ_TOOLS = ["list_stats", "read_stat", "ask_ezstat", "list_alerts"]
WRITE_TOOLS = ["track_metric", "create_alert", "delete_alert"]

allow_writes = os.environ.get("EZSTAT_ALLOW_WRITES") == "1"

ezstat_tool = {
    "type": "mcp",
    "server_label": "ezstat",
    "server_description": "Read and record the user's EzStat metrics and manage their alerts.",
    "server_url": SERVER_URL,
    "authorization": os.environ["EZSTAT_API_KEY"],
    # Only import the tools you need: fewer tools means lower cost and latency.
    "allowed_tools": READ_TOOLS + (WRITE_TOOLS if allow_writes else []),
    # Reads run without asking; anything that writes is not listed here, so it asks for approval.
    "require_approval": {"never": {"tool_names": READ_TOOLS}},
}

client = OpenAI()
prompt = " ".join(sys.argv[1:]) or "List my stats and tell me which one changed most in the last 24 hours."

response = client.responses.create(model=MODEL, tools=[ezstat_tool], input=prompt)

# Approval loop: each mcp_approval_request must be answered with an mcp_approval_response.
while True:
    requests = [item for item in response.output if item.type == "mcp_approval_request"]
    if not requests:
        break
    answers = []
    for req in requests:
        print("\nEzStat wants to call " + req.name + " with " + req.arguments)
        approved = input("Approve? [y/N] ").strip().lower() == "y"
        answers.append({"type": "mcp_approval_response", "approval_request_id": req.id, "approve": approved})
    response = client.responses.create(
        model=MODEL,
        tools=[ezstat_tool],
        previous_response_id=response.id,
        input=answers,
    )

print(response.output_text)

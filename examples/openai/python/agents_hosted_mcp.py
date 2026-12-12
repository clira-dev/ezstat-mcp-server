"""EzStat as a hosted MCP tool in the OpenAI Agents SDK (Python).

HostedMCPTool hands the whole tool round trip to OpenAI's Responses API, so the EzStat server must
be reachable from the internet (https://mcp.ezstat.dev is). Compare agents_function_tool.py, where
your own process makes the calls.

    pip install -r requirements.txt
    export OPENAI_API_KEY=... EZSTAT_API_KEY=...
    python agents_hosted_mcp.py "How many signups did we get this week?"
"""

import asyncio
import os
import sys

from agents import Agent, HostedMCPTool, Runner

READ_TOOLS = ["list_stats", "read_stat", "ask_ezstat", "list_alerts"]


async def main() -> None:
    agent = Agent(
        name="Metrics analyst",
        instructions=(
            "You answer questions about the user's product metrics with the EzStat tools. "
            "Call list_stats first when you do not know the exact stat name. "
            "Quote numbers from tool results; never invent values."
        ),
        tools=[
            HostedMCPTool(
                tool_config={
                    "type": "mcp",
                    "server_label": "ezstat",
                    "server_url": os.environ.get("EZSTAT_MCP_URL", "https://mcp.ezstat.dev"),
                    "authorization": os.environ["EZSTAT_API_KEY"],
                    "allowed_tools": READ_TOOLS,
                    "require_approval": "never",
                }
            )
        ],
    )
    question = " ".join(sys.argv[1:]) or "Which stat moved the most in the last day?"
    result = await Runner.run(agent, question)
    print(result.final_output)


asyncio.run(main())

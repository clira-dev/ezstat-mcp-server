"""EzStat as plain function tools in the OpenAI Agents SDK (Python).

Use this when the agent runs where OpenAI cannot reach an MCP server (a private network, a test
box), or when you want to enforce your own limits. Your process calls the EzStat HTTP API directly;
the key never leaves it and is never shown to the model.

    pip install -r requirements.txt
    export OPENAI_API_KEY=... EZSTAT_API_KEY=...
    python agents_function_tool.py "Count one deploy, then show me the deploy count for the last day."
"""

import asyncio
import os
import sys
import time

import httpx
from agents import Agent, Runner, function_tool

API = os.environ.get("EZSTAT_API_URL", "https://api.ezstat.dev")
KEY = os.environ["EZSTAT_API_KEY"]
http = httpx.AsyncClient(base_url=API, timeout=10.0)


def _bearer() -> dict[str, str]:
    return {"Authorization": "Bearer " + KEY}


@function_tool(needs_approval=True)  # writes data: ask a human before it runs
async def track_metric(stat: str, count: int = 1) -> str:
    """Record a counter increment for an EzStat stat (created on first use).

    Args:
        stat: Stat name: letters, numbers, dot, underscore or hyphen (max 128 chars).
        count: How much to add (default 1).
    """
    resp = await http.post("/api/ez", json={"ezkey": KEY, "stat": stat, "count": count})
    return "recorded" if resp.status_code == 200 else "failed with HTTP " + str(resp.status_code)


@function_tool
async def read_stat(name: str, hours: int = 24) -> str:
    """Read one stat's series and summary for the last N hours (read-only).

    Args:
        name: Exact stat name.
        hours: Look-back window in hours (1-720).
    """
    end = int(time.time())
    start = end - max(1, min(hours, 720)) * 3600
    iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))  # noqa: E731
    resp = await http.get("/api/v1/stats/" + name, params={"from": iso(start), "to": iso(end)}, headers=_bearer())
    if resp.status_code != 200:
        return "failed with HTTP " + str(resp.status_code)
    body = resp.json()
    return str({"name": body.get("name"), "type": body.get("type"), "summary": body.get("summary"),
                "last_points": (body.get("data") or [])[-10:]})


async def main() -> None:
    agent = Agent(
        name="Metrics assistant",
        instructions="Record and read EzStat metrics with the tools. Quote tool results; never invent numbers.",
        tools=[track_metric, read_stat],
    )
    result = await Runner.run(agent, " ".join(sys.argv[1:]) or "Show me the latest value of api.latency_ms.")
    # track_metric needs approval; in a real app resolve result.interruptions, see the Agents SDK
    # human-in-the-loop guide. This script prints what is pending instead of auto-approving.
    for item in getattr(result, "interruptions", []) or []:
        print("Approval needed for: " + str(getattr(item, "name", item)))
    print(result.final_output)
    await http.aclose()


asyncio.run(main())

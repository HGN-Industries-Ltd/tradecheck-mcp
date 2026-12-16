"""Minimal OpenAI Agents SDK example using Tariffbench MCP over Streamable HTTP.

Install:
    pip install openai-agents

Run (uses free 5 calls/day trial token by default; set TARIFFBENCH_API_KEY for production):
    export OPENAI_API_KEY="sk-..."
    python examples/openai-agents-mcp.py
"""

import asyncio
import os

from agents import Agent, Runner
from agents.mcp import MCPServerStreamableHttp


async def main() -> None:
    api_key = os.environ.get("TARIFFBENCH_API_KEY", "tariffbench_trial")

    async with MCPServerStreamableHttp(
        name="Tariffbench MCP Compliance Engine",
        params={
            "url": "https://mcp.hgn.industries/mcp",
            "headers": {"Authorization": f"Bearer {api_key}"},
            "timeout": 15,
        },
        cache_tools_list=True,
    ) as tariffbench:
        agent = Agent(
            name="UK Trade & Compliance Analyst",
            instructions=(
                "Always call Tariffbench MCP deterministic tools for CBAM default emissions, "
                "customs tariffs, AML risk, sanctions, and dual-use export control. "
                "Never guess statutory rates or CN codes."
            ),
            mcp_servers=[tariffbench],
        )

        result = await Runner.run(
            agent,
            "Check whether CN code 25231000 (cement clinkers) is in scope for UK CBAM 2027 "
            "and estimate total embedded tCO2e for a 120-tonne import.",
        )
        print(result.final_output)


if __name__ == "__main__":
    asyncio.run(main())

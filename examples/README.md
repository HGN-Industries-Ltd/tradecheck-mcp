# Tariffbench MCP Integration Examples

Copy-pasteable templates for connecting AI agents, MCP hosts, and CLI workflows to **`https://mcp.hgn.industries/mcp`** (20 deterministic zero-LLM compliance tools across 7 packs).

## 10-Second Free Trial (No Card Required)

Every example below works immediately using `Authorization: Bearer tariffbench_trial` (**5 free single-item tool calls/day per IP**). When you are ready for production volume or bulk tools, swap `tariffbench_trial` for a `pmcp_live_...` key from:

- **$10 Credit Pack (250 calls, one-time):** https://buy.stripe.com/4gMdR2eWtcjr9mc3crcs801
- **$29/mo Pro (1,500 calls/mo):** https://buy.stripe.com/3cI5kwg0xfvD8i89APcs800

## Files

| Example | Use Case |
| :--- | :--- |
| [claude-desktop-config.json](claude-desktop-config.json) | Claude Desktop, Cursor, Windsurf, and any Streamable HTTP MCP client |
| [curl-quickstart.sh](curl-quickstart.sh) | Terminal `curl` demo calling UK CBAM 2027, AML country risk, and Dual-Use export control |
| [openai-agents-mcp.py](openai-agents-mcp.py) | OpenAI Agents SDK (`MCPServerStreamableHttp`) deterministic compliance agent |
| [x402-agent-client.mjs](x402-agent-client.mjs) | Autonomous Node.js agent inspecting HTTP `402` (`PAYMENT-REQUIRED` / `WWW-Authenticate`) and settling via x402 or Bearer key |

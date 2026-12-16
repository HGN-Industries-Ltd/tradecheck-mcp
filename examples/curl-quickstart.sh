#!/usr/bin/env bash
set -euo pipefail

ENDPOINT="https://mcp.hgn.industries/mcp"
# Swap tariffbench_trial for your pmcp_live_... key for production volume & bulk tools
AUTH_HEADER="Authorization: Bearer ${TARIFFBENCH_API_KEY:-tariffbench_trial}"

echo "=== 1. List all 20 deterministic tools (free, unauthenticated) ==="
curl -sS -X POST "$ENDPOINT" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | head -c 500
echo -e "\n"

echo "=== 2. UK CBAM 2027 scope & HMRC Force-of-Law default value (Cement clinkers 25231000) ==="
curl -sS -D - -X POST "$ENDPOINT" \
  -H "Content-Type: application/json" \
  -H "$AUTH_HEADER" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cbam_scope_check","arguments":{"cnCode":"25231000"}}}'
echo -e "\n"

echo "=== 3. Cross-border AML corridor screening (GB -> TR -> RU) ==="
curl -sS -X POST "$ENDPOINT" \
  -H "Content-Type: application/json" \
  -H "$AUTH_HEADER" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"aml_corridor_screen","arguments":{"originIso2":"GB","intermediaryIso2":["TR"],"destinationIso2":"RU"}}}'
echo -e "\n"

echo "=== 4. UK/EU Dual-Use export control triage (Semiconductors 85423100 -> RU) ==="
curl -sS -X POST "$ENDPOINT" \
  -H "Content-Type: application/json" \
  -H "$AUTH_HEADER" \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"export_control_screen","arguments":{"cnCode":"85423100","destinationIso2":"RU"}}}'
echo -e "\n"

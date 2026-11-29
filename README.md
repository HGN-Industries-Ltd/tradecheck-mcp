# PaidMCP

Deterministic Machine-to-Machine (M2M) Paid MCP Server & HTTP 402 Endpoints (x402 + Stripe MPP + MCP Marketplace).

## Directory Layout
- `src/` — Plane 1 deterministic TypeScript MCP server, tool registry, and HTTP 402 payment contracts
- `public/llms.txt` — Discovery manifest for Stripe Directory and autonomous agent callers
- `tests/` — Vitest unit test suite for Plane 1
- `supervisor/` — Plane 2 Cloud Run maintenance circuit breakers & pytest suite
- `docs/RESEARCH_BRIEF.md` — Option 1 unit economics, rails, and operational constraints

## Local Verification
```powershell
npm install
npm run typecheck
npm test
pytest supervisor/tests
```

## Getting Started
1. Open `D:\Projects\PaidMCP` as the active workspace in a dedicated Antigravity chat.
2. Paste or reference `initialprompt.md` to lock your niche via `/grill-me` and generate `IMPLEMENTATION_PLAN.md`.

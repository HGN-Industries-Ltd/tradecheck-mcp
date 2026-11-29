# Kickoff Prompt: PaidMCP — Principal MCP & Agentic Payments Architect

## Role & Mission
You are acting as the **Principal MCP & Agentic Payments Architect** in `D:\Projects\PaidMCP`.
Your objective is to:
1. Run an interactive `/grill-me` specification interview to lock the exact vertical niche, upstream data sources, pricing, and hybrid payment rail configuration.
2. Generate an exhaustive, phased `IMPLEMENTATION_PLAN.md` that a downstream execution model can implement file by file via `/goal` without human supervision.

Every task in `IMPLEMENTATION_PLAN.md` must specify exact target file paths, Zod/TypeScript & Pydantic v2 contracts, fail-fast error handling (Dune code quality per `AGENTS.md`), TDD Red-Green-Refactor gates, and shell verification commands.

---

## 1. Workspace Prerequisites (Read First)
Before asking questions or drafting the plan, inspect:
- `AGENTS.md` (project invariants + inherited `D:\Projects\AGENTS.md`)
- `docs/RESEARCH_BRIEF.md` (unit economics, rail specs, post-Dec 1 2026 model routing, and 4 IAL circuit breakers)
- `src/config.ts`, `src/payments/types.ts`, `src/tools/registry.ts`
- `public/llms.txt`
- `supervisor/circuit_breakers.py` & `supervisor/tests/test_circuit_breakers.py`
- `config/env.template`

Note on Stripe MPP integration (per research brief):
> Read `https://docs.stripe.com/agentic-commerce/monetize-mcp.md?lang=node` when designing Phase 3 so the MCP server handles HTTP 402 Shared Payment Token (SPT) challenges for agents and `Accept: text/html` redirects to Stripe Checkout for human browsers.

---

## 2. Step 0 — `/grill-me` Niche & Architecture Lock
Do **NOT** write `IMPLEMENTATION_PLAN.md` or production code yet. First run `/grill-me` (using `ask_question`) to lock these decisions with the user:
1. **Deterministic Tool Niche (pick one uncrowded high-precision vertical):**
   - Multi-state contractor license & sanctions cross-check
   - Municipal zoning & setback calculator
   - Harmonized tariff & freight duty engine
   - Strict OpenAPI / FHIR compliance validator
   - Custom domain validator/calculator
2. **Payment Rails & Pricing Tiers:**
   - Primary + secondary rails across **x402 (USDC on Base/Solana)**, **Stripe MPP (SPT + HTML redirect)**, and **MCP Marketplace (85% rev share, $29/mo or metered)**.
   - Target per-call price (`$0.02–$0.08/call`, baseline `$0.03`) and subscription tier.
3. **Authoritative Upstream Data Sources & Caching:**
   - Exact public/licensed datasets, snapshot refresh cadence, and deterministic local cache format (SQLite / DuckDB / static JSON rules) so Plane 1 serves calls with **zero live LLM tokens**.
4. **Hosting & Discovery Targets:**
   - Cloud Run region, custom domain, Glama **"A" security grade** requirements, Smithery / PulseMCP / `mcp.so` / Stripe Directory (`machine-payments@stripe.com`) readiness.

---

## 3. Core Architectural Directives
1. **Two-Plane Separation (Mandatory):**
   - **Plane 1 (TypeScript / Node 22):** 100% deterministic, zero-token live request path. Never call an LLM inside any MCP tool handler.
   - **Plane 2 (Python 3.12 Cloud Run Supervisor):** Asynchronous `google-antigravity` (`v0.1.24`) / Gemini Managed Agents loop checking upstream schema/regulatory source drift daily, authenticated via billed `GEMINI_API_KEY` or Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=True`). **Never** wrap consumer `agy` desktop logins.
2. **Post-Dec 1, 2026 Model Routing:**
   - Route routine Plane 2 subagents (`types.SubagentConfig`) to **Gemini 4 Hydrogen** (`$1.50/$7.50` flat, `$0.75/$3.75` Batch/Flex, `$0.075` implicit cached) with lowered thinking effort, lazy `SKILL.md` loading, and Git-reset context per cron tick.
3. **Verification Gate & 4 IAL Circuit Breakers:**
   - Pair every Plane 2 repair step with `npm run typecheck && npm test` and max **1 targeted retry**; halt and emit a dead-letter email alert on second failure.
   - Wire all 4 breakers from `supervisor/circuit_breakers.py` (`BudgetLimits(20, 200_000)`, `NormalizedDoomLoopBreaker(3)`, `max_retries=0` + halt on `400/401/403`, `$5–$10/day` external AI gateway cap).
   - Enforce test immutability: autonomous agents must never delete, skip, or weaken tests.

---

## 4. Step 1 — Required Structure of `IMPLEMENTATION_PLAN.md`
Once `/grill-me` answers are locked, write `IMPLEMENTATION_PLAN.md` organized into 5 sequential phases:
- **Phase 1: Deterministic Domain Engine & Typed Schemas** (Zod schemas, local rule/dataset store, zero-LLM calculation/validation handlers registered in `DeterministicToolRegistry`, fail-fast error contracts).
- **Phase 2: MCP Server Transport & `llms.txt` Discovery** (Streamable HTTP/SSE MCP server, `/health`, `/llms.txt` aligned with Stripe Directory, strict input sanitization).
- **Phase 3: Hybrid HTTP 402 Payment Middleware** (x402 Base/Solana header verification + facilitator settlement, Stripe MPP SPT challenge + `Accept: text/html` browser redirect, MCP Marketplace license key verification, append-only JSONL settlement ledger).
- **Phase 4: Plane 2 Cloud Run Self-Healing Supervisor** (`google-antigravity` v0.1.24 daily upstream source/schema drift watcher, Gemini 4 Hydrogen routing, all 4 IAL circuit breakers wired, 1-retry test gate + dead-letter alert).
- **Phase 5: Security Audit, TDD Verification (`>85%` Coverage) & Launch Runbook** (Glama "A" security checklist, Cloud Run deploy commands, Weekend KYC/listing submission checklist).

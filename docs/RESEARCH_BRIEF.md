# PaidMCP — Research Brief (Option 1: M2M Paid MCP Servers & HTTP 402 Endpoints)

Source Research: [Unsaturated Agentic Income Streams](https://docs.google.com/document/d/1iFEbfymSxjbbq2xHnVGyOs1XkMRZAp4MPP_pFkmbaDA/edit?usp=drivesdk)

## 1. Market Opportunity & Why It Works
- **Gap:** 11,000–17,000+ public MCP servers exist in late 2026, yet almost all are unmonetized hobbyist repos because legacy human checkouts block autonomous agents from paying.
- **Customer:** Autonomous AI agents and developer hosts (zero human consumer support; machines consume strictly typed JSON schemas).
- **What to Build:** **Deterministic verification, regulatory lookup, or domain-math MCP tools** where LLMs hallucinate if they guess—compelling orchestrators to pay pennies per call for exact outputs:
  1. Multi-state contractor license and sanctions cross-checks
  2. Municipal zoning and setback calculators
  3. Harmonized tariff and freight duty engines
  4. Strict OpenAPI / FHIR compliance validators

## 2. Hybrid Distribution & Payment Rails
Early commercial x402 volume (~199M lifetime transactions; 3.3M calls in a recent 30-day window averaging $0.46) justifies exposing **one deterministic server** across three complementary rails:
1. **x402 Protocol (HTTP 402 USDC on Base / Solana):** Sub-second settlement via Coinbase CDP or Stripe crypto PaymentIntent verifier; zero user accounts, zero API keys, zero chargebacks, ~100% creator retention minus sub-cent gas.
2. **Stripe Machine Payments Protocol (MPP):** Handles HTTP 402 Shared Payment Token (SPT) challenges for agent wallets while redirecting human browsers (`Accept: text/html`) to standard checkout. Qualifies for **Stripe Directory** via `llms.txt` + email to `machine-payments@stripe.com` with `STRIPE_PROFILE_ID`.
   - Official Stripe setup prompt for `agy`:
     `Read https://docs.stripe.com/agentic-commerce/monetize-mcp.md?lang=node, and update my MCP server to use MPP...`
3. **MCP Marketplace & Directories:** MCP Marketplace (5,800+ servers, ~1,000 devs; **85% revenue share** vs 80% on MCPize; Stripe Connect payouts + security scanning). Cross-list on **Glama** (target **"A" security grade**), **Smithery**, **PulseMCP**, and **mcp.so**.

## 3. Modeled Unit Economics (Steady-State Target)
- **Gross Revenue:** `$2,160/month` (72,000 calls @ `$0.03/call`, or 74 keys @ `$29/month`)
- **Costs:** 15% marketplace fee (`$324`), Cloud Run hosting (`$18`), proxies (`$45`), Plane 2 `agy` maintenance tokens (`$12`)
- **Net Profit:** **`$1,761/month` (81.5% margin)** — climbing **>94%** on direct x402 traffic
- **Churn & Timeline:** Usage-based APIs average ~2.1% monthly churn (46% lower than flat-rate SaaS). Solo B2B APIs typically require 4–12 months to reach steady volume.

## 4. Non-Negotiable Architecture & Safety Constraints
- **Two-Plane Split:**
  - **Plane 1 (Live Fast Path):** Synchronous, zero-token deterministic TypeScript/Node engine. Never invoke LLMs inside paid customer tool calls.
  - **Plane 2 (Cloud Run Self-Healing Loop):** `google-antigravity` Python SDK (`v0.1.24`) or Gemini Managed Agents API on a dedicated billed `GEMINI_API_KEY` or Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=True`). **Never** wrap a consumer `agy` login (ToS ban risk).
- **Post-Dec 1, 2026 Model Routing:** Gemini 4 Argon & 3.8 Flash retire Nov 30, 2026; Gemini 4 Carbon doubles to `$4.00/$20.00` per 1M tokens Dec 1, 2026. Route routine Plane 2 `SubagentConfig` checks to **Gemini 4 Hydrogen** (`$1.50/$7.50` flat; `$0.75/$3.75` Batch/Flex; `$0.075` cached) with lowered thinking effort and Git-reset context per cron tick.
- **Verification Gate:** Pair every Plane 2 edit with `npm test` + `npm run typecheck` and max **1 targeted retry** (95.1% 20-step reliability vs 35.8% unchecked); halt and alert on second failure.
- **4 IAL Circuit Breakers (`supervisor/circuit_breakers.py`):**
  1. `BudgetLimits(max_model_calls=20, max_total_tokens=200_000)` — zero auto-restart.
  2. `NormalizedDoomLoopBreaker(threshold=3)` — strips casing, spaces, timestamps; aborts on 3 identical normalized calls.
  3. Zero implicit HTTP retries (`max_retries == 0`; halt immediately on HTTP 400/401/403).
  4. External AI gateway (e.g., Prune or SupraWall) with hard `$5–$10/day` key limit.

## 5. Weekend Setup Checklist
1. **Human KYC & Payouts (~90m):** Dedicated GitHub, Stripe Connect (MPP + MCP Marketplace), Base/Solana USDC address (x402).
2. **Cloud Run & Spend Brakes (~45m):** GCP project, billed `GEMINI_API_KEY` / Vertex AI, `$10/day` gateway cap.
3. **Lock Specs & Tests (~3h):** `/grill-me` + `/goal` locally (`>85%` coverage, test-immutability rule).
4. **Publish Listings (~60m):** Glama "A" grade, MCP Marketplace, Smithery/PulseMCP/`mcp.so`, email `machine-payments@stripe.com` with `STRIPE_PROFILE_ID`, `llms.txt` URL, and sample prompts.
5. **Activate Cron Supervisor (~15m):** Daily upstream schema/source drift check + dead-letter email alert.

# PaidMCP — Project Architecture & Governance

Inherits all universal engineering directives from [`D:\Projects\AGENTS.md`](file:///D:/Projects/AGENTS.md) and [`D:\Projects\governance\state.md`](file:///D:/Projects/governance/state.md).

---

## 1. Architecture Map
- **Plane 1 (Zero-Token Deterministic Fast Path — TypeScript / Node 22):**
  - `src/config.ts`: Fail-fast Zod environment validation (`HTTP_MAX_RETRIES === 0`, payment rail guards).
  - `src/payments/types.ts`: Discriminated unions for `x402`, `stripe_mpp`, and `mcp_marketplace_key`.
  - `src/tools/registry.ts`: Deterministic `DeterministicToolRegistry` (no live LLM calls in tool handlers).
  - `public/llms.txt`: Machine-readable discovery manifest for Stripe Directory and agent hosts.
- **Plane 2 (Cloud Run Asynchronous Maintenance — Python 3.12):**
  - `supervisor/circuit_breakers.py`: Four mandatory IAL circuit breakers (budget ceiling, normalized doom-loop breaker, zero implicit HTTP retries, external gateway cap).
  - `supervisor/tests/test_circuit_breakers.py`: Unit tests for all four IAL breakers.

---

## 2. Hard Domain Invariants
1. **Zero-Token Plane 1:** Paid MCP tool execution MUST remain 100% deterministic with zero LLM invocations per request.
2. **Zero Consumer Login Wrapping:** Plane 2 Cloud Run maintenance MUST authenticate exclusively via billed `GEMINI_API_KEY` or Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=True`), never a personal/consumer `agy` session.
3. **Test Immutability:** Autonomous Plane 2 agents are strictly forbidden from deleting, skipping, or weakening any test assertion to pass a verification gate.
4. **Zero Implicit HTTP Retries:** All outbound HTTP/SDK clients must enforce `max_retries=0` and halt on `400`, `401`, or `403`.

---

## 3. Verification Commands
```powershell
npm run typecheck
npm test
pytest supervisor/tests
```

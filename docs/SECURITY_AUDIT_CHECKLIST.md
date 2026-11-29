# Glama "A" Security Audit Checklist — PaidMCP

Run every gate below prior to container build, Cloud Run deployment, and Glama / Stripe Directory submission.

## 1. Plane 1 Static Security & Zero-LLM Invariants
- [ ] **No dynamic execution in `src/`:** Zero occurrences of `eval(`, `new Function`, `child_process`, or shell spawning in `src/`.
- [ ] **Zero LLM SDKs in Plane 1:** `package.json` contains zero LLM client packages (`@google/genai`, `openai`, `@anthropic-ai/sdk`).
- [ ] **Zero implicit HTTP retries:** Every outbound client enforces `maxRetries: 0` (`strict_fetch.ts`), `maxNetworkRetries: 0` (`stripe_mpp_verifier.ts`), and `autoRetry: false, maxRetries: 0` (`ledger.ts`, `gcs_sync.ts`).
- [ ] **Strict input schemas:** All 8 tool schemas and `EnvSchema` use Zod `.strict()` validation and reject invalid/oversized payloads (`MAX_MCP_BODY_BYTES = 262_144`).
- [ ] **Zero secret leakage:** `GET /llms.txt` and `GET /health` never serialize `STRIPE_SECRET_KEY`, `MPP_SECRET_KEY`, or `MCP_MARKETPLACE_API_KEY`.
- [ ] **Read-only SQLite integrity:** `ReadOnlySnapshotStore` verifies exact SHA-256 against `snapshot_manifest.json` before opening with `{ readOnly: true }` and `PRAGMA query_only = ON`.

## 2. Dependency & Supply-Chain Hygiene
- [ ] `npm audit --omit=dev --audit-level=high` exits `0`.
- [ ] `package-lock.json` is committed and installed via `npm ci --omit=dev` in the production Docker stage.
- [ ] Zero native C++ build packages (`python3`, `make`, `g++`) in the runtime `node:22-alpine` image (`node:sqlite` built-in).

## 3. Container & Runtime Hardening
- [ ] `.dockerignore` excludes `.env*`, `.git`, `tests/`, `supervisor/`, and fixture DBs.
- [ ] Container runs as non-root UID/GID `1001:1001` (`paidmcp`).
- [ ] Container operates cleanly with `--read-only` root filesystem and ephemeral `/tmp` mount (`LEDGER_LOCAL_PATH=/tmp/paidmcp_ledger.jsonl`).
- [ ] All HTTP responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'`, and `Strict-Transport-Security`.

## 4. Test & Coverage Gates
- [ ] `npm run typecheck` exits `0`.
- [ ] `npm run test:coverage` exits `0` with `>= 85%` lines, functions, branches, and statements.
- [ ] `pytest supervisor/tests --cov=supervisor --cov-fail-under=85` exits `0` with `>= 85%` coverage.

## 5. Live Compiled Smoke Test (Zero Local Docker Required)
```powershell
npm run build
$env:NODE_ENV="production"
$env:PORT="8080"
$env:HTTP_MAX_RETRIES="0"
$env:ACTIVE_PACKS="all"
$env:X402_RECEIVER_ADDRESS="0x1111111111111111111111111111111111111111"
$env:STRIPE_CHECKOUT_URL="https://buy.stripe.com/test_paidmcp"
$proc = Start-Process -PassThru -NoNewWindow node "dist/server/main.js"
Start-Sleep -Seconds 2

# 1. Liveness (200)
curl.exe -fsS http://127.0.0.1:8080/health
# 2. Discovery manifest (200, zero secrets)
curl.exe -fsS http://127.0.0.1:8080/llms.txt
# 3. Free MCP tools/list (200, 8 tools)
curl.exe -fsS -X POST http://127.0.0.1:8080/mcp -H "Content-Type: application/json" `
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
# 4. Unpaid tools/call -> HTTP 402 with PAYMENT-REQUIRED header
curl.exe -i -X POST http://127.0.0.1:8080/mcp -H "Content-Type: application/json" `
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tariff_lookup","arguments":{"jurisdiction":"GB","code":"3209100000"}}}'
# 5. Browser GET /mcp with Accept: text/html -> HTTP 303 redirect to Stripe Checkout
curl.exe -i -H "Accept: text/html" http://127.0.0.1:8080/mcp

Stop-Process -Id $proc.Id
```

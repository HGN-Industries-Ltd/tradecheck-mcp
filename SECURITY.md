# Security Policy — PaidMCP

## Architectural Security Guarantees
1. **Zero-LLM Plane 1 Execution:** All live MCP tool requests execute 100% deterministic TypeScript logic against a SHA-256-verified, read-only SQLite snapshot (`node:sqlite`, `PRAGMA query_only = ON`). No LLM SDKs or outbound upstream data calls exist on the live request path.
2. **Strict Input & Transport Hardening (Glama "A" Grade):**
   - `256 KiB` strict request body cap (`413 Payload Too Large`).
   - Strict `Content-Type: application/json` enforcement on `POST /mcp`.
   - Strict Zod `.strict()` schema validation on every tool input.
   - Zero `eval`, `new Function`, `child_process`, or dynamic code execution in Plane 1 (`src/`).
   - Security headers on every response (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'`, `Strict-Transport-Security`).
3. **Zero Implicit HTTP Retries & Fail-Closed Payment Verification:**
   - Every outbound verifier (`x402` facilitator, Stripe SDK `maxNetworkRetries: 0`, MCP Marketplace verifier, GCS client `autoRetry: false`) enforces `max_retries = 0` and halts immediately on HTTP `400`, `401`, or `403`.
   - Payment failures fail closed with HTTP `402` — tools never execute on unverified proofs.
4. **Zero-PII Append-Only Settlement Ledger:**
   - Settlement records store only UUIDs, timestamps, rail identifiers, settlement IDs, pack/tool names, USD amounts, snapshot SHA-256, and request body SHA-256. No raw API keys, signatures, emails, or tool inputs are persisted.
5. **Container Hardening:**
   - Multi-stage `node:22-alpine` image with zero native C++ build toolchains (`node:sqlite` built-in), non-root `paidmcp` user (UID 1001), and read-only root filesystem compatibility (`/tmp` ephemeral only).

## Canonical MCP Tool Integrity & Attestation
- **Canonical Tools List SHA-256 Digest (20 tools across 7 packs):** `ba24dcb9b487cfe6746dcb1a8bdbb943645aca79566be24330df74fabf547d1d`
- Computed deterministically at startup over ASCII-sorted MCP tool descriptors (`tools/list`) using canonical JSON and SHA-256. Published dynamically via `/llms.txt` and `/status`.

## Reporting a Vulnerability & EU Cyber Resilience Act (CRA) Disclosure
- **Security Contact:** [`ops@hgn.industries`](mailto:ops@hgn.industries)
- **RFC 9116 Policy:** `https://mcp.hgn.industries/.well-known/security.txt`
- **Coordinated Vulnerability Disclosure:** Please report suspected security vulnerabilities or actively exploited weaknesses privately to `ops@hgn.industries` with reproduction steps and affected endpoints. We acknowledge reports promptly and coordinate remediation prior to public disclosure.
- **EU CRA Reporting Readiness:** Where applicable for actively exploited vulnerabilities or severe security incidents affecting the service or distributed components, HGN Industries Ltd maintains incident response runbooks aligned with 24-hour early-warning and 72-hour vulnerability notification timelines.

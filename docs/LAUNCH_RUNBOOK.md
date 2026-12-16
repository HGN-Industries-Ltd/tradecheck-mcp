# PaidMCP — Cloud Run Deployment & 5-Directory Launch Runbook

## 1. GCP Infrastructure Bootstrap (`europe-west2` London Primary)

Set your project variables:
```powershell
$PROJECT_ID = "your-gcp-project-id"
$REGION = "europe-west2"
$AR_REPO = "paidmcp"
$PUBLIC_DOMAIN = "https://mcp.hgn.industries"
```

### 1.1 Enable APIs & Create Artifact Registry + GCS Buckets
```powershell
gcloud config set project $PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com cloudscheduler.googleapis.com storage.googleapis.com aiplatform.googleapis.com

gcloud artifacts repositories create $AR_REPO `
  --repository-format=docker `
  --location=$REGION

# Versioned snapshot bucket (Plane 2 writes verified snapshots; Plane 1 reads)
gcloud storage buckets create "gs://${PROJECT_ID}-paidmcp-snapshots" `
  --location=$REGION --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update "gs://${PROJECT_ID}-paidmcp-snapshots" --versioning

# Append-only settlement ledger bucket (30-day retention policy)
gcloud storage buckets create "gs://${PROJECT_ID}-paidmcp-ledger" `
  --location=$REGION --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update "gs://${PROJECT_ID}-paidmcp-ledger" --retention-period=30d
```

### 1.2 Provision Secrets in Secret Manager
Store each secret cleanly (never bake into Docker images or `llms.txt`). Only provision `GEMINI_API_KEY` if opting out of Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=false`):
```powershell
foreach ($name in @(
  "PAIDMCP_STRIPE_SECRET_KEY",
  "MPP_SECRET_KEY",
  "MCP_MARKETPLACE_API_KEY",
  "RESEND_API_KEY",
  "GITHUB_TOKEN"
)) {
  gcloud secrets create $name --replication-policy="automatic"
}
# Populate each value:
# "rk_live_..." | gcloud secrets versions add PAIDMCP_STRIPE_SECRET_KEY --data-file=-
```

### 1.3 Provision Least-Privilege Service Accounts & Scoped IAM Bindings
Never deploy Cloud Run workloads under the default Compute Engine service account. Separate Plane 1 (untrusted external MCP requests) from Plane 2 (snapshot publication, Vertex AI repair, GitHub PRs, dead-letter alerts) and Cloud Scheduler:
```powershell
$PLANE1_SA = "paidmcp-plane1-sa@${PROJECT_ID}.iam.gserviceaccount.com"
$PLANE2_SA = "paidmcp-plane2-sa@${PROJECT_ID}.iam.gserviceaccount.com"
$SCHEDULER_SA = "paidmcp-scheduler@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts create paidmcp-plane1-sa --display-name="PaidMCP Plane 1 Runtime"
gcloud iam service-accounts create paidmcp-plane2-sa --display-name="PaidMCP Plane 2 Supervisor"
gcloud iam service-accounts create paidmcp-scheduler --display-name="PaidMCP Daily Scheduler"

# Plane 1 per-bucket bindings: read-only snapshots, append-only settlement ledger
gcloud storage buckets add-iam-policy-binding "gs://${PROJECT_ID}-paidmcp-snapshots" `
  --member="serviceAccount:${PLANE1_SA}" --role="roles/storage.objectViewer"
gcloud storage buckets add-iam-policy-binding "gs://${PROJECT_ID}-paidmcp-ledger" `
  --member="serviceAccount:${PLANE1_SA}" --role="roles/storage.objectCreator"

# Plane 1 per-secret bindings: payment rails ONLY (zero access to GITHUB_TOKEN or RESEND_API_KEY)
foreach ($secret in @("PAIDMCP_STRIPE_SECRET_KEY", "MPP_SECRET_KEY", "MCP_MARKETPLACE_API_KEY")) {
  gcloud secrets add-iam-policy-binding $secret `
    --member="serviceAccount:${PLANE1_SA}" --role="roles/secretmanager.secretAccessor"
}

# Plane 2 per-bucket binding: snapshot publication ONLY (zero access to settlement ledger)
gcloud storage buckets add-iam-policy-binding "gs://${PROJECT_ID}-paidmcp-snapshots" `
  --member="serviceAccount:${PLANE2_SA}" --role="roles/storage.objectUser"

# Plane 2 per-secret bindings: supervisor alerting & PRs ONLY (zero access to payment secrets)
foreach ($secret in @("RESEND_API_KEY", "GITHUB_TOKEN")) {
  gcloud secrets add-iam-policy-binding $secret `
    --member="serviceAccount:${PLANE2_SA}" --role="roles/secretmanager.secretAccessor"
}

# Plane 2 Vertex AI inference (billed project IAM; zero consumer login wrapping)
gcloud projects add-iam-policy-binding $PROJECT_ID `
  --member="serviceAccount:${PLANE2_SA}" --role="roles/aiplatform.user"
```

---

## 2. Build & Deploy Plane 1 (Zero-Token Deterministic MCP Server)

### 2.1 Build & Push Plane 1 Image Remotely via Cloud Build (Zero Local Docker)
Plane 1 bootstraps and verifies the SQLite snapshot from `GCS_SNAPSHOT_BUCKET` on cold start if local seed files are not present, so clean git checkouts build without baking local data files:
```powershell
$PLANE1_IMAGE = "${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/plane1:latest"
gcloud builds submit --tag $PLANE1_IMAGE .
```

### 2.2 Deploy Unified Service (`ACTIVE_PACKS=all`, 20 Tools)
```powershell
gcloud run deploy paidmcp-api `
  --image=$PLANE1_IMAGE `
  --region=$REGION `
  --platform=managed `
  --service-account=$PLANE1_SA `
  --allow-unauthenticated `
  --port=8080 `
  --min-instances=0 `
  --max-instances=20 `
  --concurrency=80 `
  --cpu=1 `
  --memory=512Mi `
  --set-env-vars="NODE_ENV=production,GCP_REGION=${REGION},ACTIVE_PACKS=all,HTTP_MAX_RETRIES=0,PUBLIC_BASE_URL=${PUBLIC_DOMAIN},X402_NETWORK=base,X402_FACILITATOR_URL=https://x402.org/facilitator,X402_RECEIVER_ADDRESS=0xYOUR_BASE_WALLET,STRIPE_PROFILE_ID=prof_YOUR_ID,STRIPE_CHECKOUT_URL=https://buy.stripe.com/YOUR_LINK,MCP_MARKETPLACE_VERIFY_URL=https://api.mcpmarketplace.example/v1/verify,GCS_SNAPSHOT_BUCKET=${PROJECT_ID}-paidmcp-snapshots,GCS_LEDGER_BUCKET=${PROJECT_ID}-paidmcp-ledger" `
  --set-secrets="STRIPE_SECRET_KEY=PAIDMCP_STRIPE_SECRET_KEY:latest,MPP_SECRET_KEY=MPP_SECRET_KEY:latest,MCP_MARKETPLACE_API_KEY=MCP_MARKETPLACE_API_KEY:latest"
```

### 2.3 Optional Per-Pack Subdomain Deployments (Same Container Image)
Deploy specialized per-pack MCP endpoints across all 7 packs (`tariff`, `validate`, `sanctions`, `planning`, `cbam`, `aml`, `export_control`) for tightest directory discovery ranking:
```powershell
foreach ($pack in @("tariff", "validate", "sanctions", "planning", "cbam", "aml", "export_control")) {
  gcloud run deploy "paidmcp-${pack}" `
    --image=$PLANE1_IMAGE `
    --region=$REGION `
    --service-account=$PLANE1_SA `
    --allow-unauthenticated `
    --set-env-vars="NODE_ENV=production,GCP_REGION=${REGION},ACTIVE_PACKS=${pack},HTTP_MAX_RETRIES=0,PUBLIC_BASE_URL=https://${pack}.paidmcp.dev,X402_NETWORK=base,X402_FACILITATOR_URL=https://x402.org/facilitator,X402_RECEIVER_ADDRESS=0xYOUR_BASE_WALLET,STRIPE_PROFILE_ID=prof_YOUR_ID,STRIPE_CHECKOUT_URL=https://buy.stripe.com/YOUR_LINK,MCP_MARKETPLACE_VERIFY_URL=https://api.mcpmarketplace.example/v1/verify,GCS_SNAPSHOT_BUCKET=${PROJECT_ID}-paidmcp-snapshots,GCS_LEDGER_BUCKET=${PROJECT_ID}-paidmcp-ledger" `
    --set-secrets="STRIPE_SECRET_KEY=PAIDMCP_STRIPE_SECRET_KEY:latest,MPP_SECRET_KEY=MPP_SECRET_KEY:latest,MCP_MARKETPLACE_API_KEY=MCP_MARKETPLACE_API_KEY:latest"
}
```

---

## 3. Build & Schedule Plane 2 (Daily 03:00 UTC Self-Healing Supervisor)

```powershell
$PLANE2_IMAGE = "${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/plane2-supervisor:latest"
gcloud builds submit --config=supervisor/cloudbuild.yaml --substitutions="_IMAGE=${PLANE2_IMAGE}" .

gcloud run jobs deploy paidmcp-supervisor `
  --image=$PLANE2_IMAGE `
  --region=$REGION `
  --service-account=$PLANE2_SA `
  --tasks=1 `
  --max-retries=0 `
  --task-timeout=15m `
  --set-env-vars="HTTP_MAX_RETRIES=0,GOOGLE_GENAI_USE_VERTEXAI=true,GOOGLE_CLOUD_PROJECT=${PROJECT_ID},GOOGLE_CLOUD_LOCATION=${REGION},AI_GATEWAY_BASE_URL=https://gateway.suprawall.example/v1,AI_GATEWAY_DAILY_CAP_USD=10,GCS_SNAPSHOT_BUCKET=${PROJECT_ID}-paidmcp-snapshots,GITHUB_REPO=HGN-Industries-Ltd/tradecheck-mcp,DEAD_LETTER_EMAIL=ops@hgn.industries" `
  --set-secrets="RESEND_API_KEY=RESEND_API_KEY:latest,GITHUB_TOKEN=GITHUB_TOKEN:latest"

# Scope scheduler invoker permission strictly to the supervisor job
gcloud run jobs add-iam-policy-binding paidmcp-supervisor `
  --region=$REGION `
  --member="serviceAccount:${SCHEDULER_SA}" `
  --role="roles/run.invoker"

gcloud scheduler jobs create http paidmcp-daily-supervisor `
  --location=$REGION `
  --schedule="0 3 * * *" `
  --time-zone="Etc/UTC" `
  --uri="https://${REGION}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${PROJECT_ID}/jobs/paidmcp-supervisor:run" `
  --http-method=POST `
  --oauth-service-account-email=$SCHEDULER_SA
```

---

## 4. Weekend KYC & 5-Directory Launch Checklist

1. **Base Mainnet USDC / x402 (Coinbase CDP):**
   - Configure non-custodial Base mainnet EVM wallet address in `X402_RECEIVER_ADDRESS`.
   - Verify Coinbase CDP Facilitator URL (`X402_FACILITATOR_URL`) accepts Base mainnet `eip155:8453` USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`).
   - Run live `$0.03` test call against `tariff_lookup` and confirm settlement tx in `PAYMENT-RESPONSE` and `gs://${PROJECT_ID}-paidmcp-ledger`.
2. **Stripe UK Entity, Billing Portal, B2B Gate & Stripe Directory:**
   - Complete Stripe UK business KYC and enable **Machine Payments Protocol (MPP / Shared Payment Tokens)** and the hosted **Stripe Customer Portal** (enable subscription cancellation with zero friction and set `STRIPE_BILLING_PORTAL_URL`).
   - Configure `STRIPE_PRO_PRICE_ID`, `STRIPE_CREDIT_PACK_PRICE_ID`, `STRIPE_CHECKOUT_URL`, and `STRIPE_CREDIT_PACK_URL` so `/checkout` enforces the B2B attestation gate and `/billing` launches 1-click Stripe Customer Portal sessions (`POST /billing/portal`).
   - Optional MCP OAuth 2.1 (2026-07-28 spec): set `MCP_OAUTH_ISSUER`, `MCP_OAUTH_SCOPES`, and `MCP_OAUTH_JWKS_URI` when an Authorization Server is active; RFC 9728 metadata is served at `GET /.well-known/oauth-protected-resource`.
   - Verify `https://mcp.hgn.industries/llms.txt` publicly advertises `STRIPE_PROFILE_ID`, tool catalog, and prices.
   - Send Stripe Directory listing submission to **`machine-payments@stripe.com`** with `STRIPE_PROFILE_ID`, `https://mcp.hgn.industries/llms.txt`, and `https://mcp.hgn.industries/mcp`.
3. **Glama ("A" Security Grade):**
   - Submit repository and live MCP endpoint to Glama.
   - Confirm `SECURITY.md`, read-only container hygiene, zero LLM tokens on Plane 1, and strict Zod schemas achieve an **"A" security grade** badge.
4. **MCP Marketplace Tier:**
   - Register the server with `$29/mo` (1,500 calls/mo) subscription tier and tiered metered pricing (`$0.03` / `$0.06` / `$0.07`).
   - Connect Stripe Connect UK payouts and configure `MCP_MARKETPLACE_API_KEY` + `MCP_MARKETPLACE_VERIFY_URL`.
5. **Cross-List on Active Agent Directories:**
   - Submit canonical `POST https://mcp.hgn.industries/mcp` and `GET https://mcp.hgn.industries/llms.txt` to **PulseMCP**, **`mcp.so`**, and the **Official MCP Registry** (`registry.modelcontextprotocol.io`). *(Note: Smithery retired its proxy/CLI/accounts on Oct 31, 2026 and now operates solely as a curated non-proxied directory powered by Arcade.dev showing direct MCP URLs.)*

---

## 5. 1 January 2027 UK CBAM & Tariff Code Cutover Procedure (`COMP-TC-28`)

Execute and verify on **1 January 2027 (00:05 UTC+)** after HMRC publishes commencement UK CBAM & 2027 UK Global Online Tariff updates:

```powershell
# 1. Rebuild & publish verified production SQLite snapshot (captures 2027 commodity/suspension validity_end_date & commencement metadata)
python -m supervisor.runner

# 2. Verify cutover readiness gate exits 0 (status: CUTOVER_VERIFIED)
python -m supervisor.cutover_2027 `
  --sqlite data/paidmcp.sqlite `
  --manifest data/snapshot_manifest.json `
  --as-of-date 2027-01-01

# 3. Verify live /health endpoint serves new 2027 snapshotSha256 and builtAtUtc >= 2027-01-01T00:00:00Z
curl -sS https://mcp.hgn.industries/health
```

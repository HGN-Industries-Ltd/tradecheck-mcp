# PaidMCP Agentic Social Pipeline (Option B — Direct Native APIs + Human Approval Gate)

PaidMCP's social pipeline runs inside Plane 2 (`supervisor/social/`) backed by Firestore (`social_posts` collection) with a **hard `DRAFT → APPROVED → PUBLISHED` human approval gate**:

- **Zero SaaS cost ($0/mo):** Publishes directly via official X API v2 (Free tier, OAuth 1.0a), LinkedIn Organization Posts API (`HGN Industries Ltd` Company Page), and Bluesky ATProto API.
- **Zero hallucinations & zero accidental posting:** Plane 2 (`paidmcp-supervisor`, `03:00 UTC` daily) automatically drafts factual regulatory change summaries whenever live UK FCDO/OFAC sanctions, HMRC UK CBAM 2027, or tariff counts change and emails an approval digest to `ops@hgn.industries`. Nothing can ever be published without explicit `approve` + `publish`.
- **Zero implicit retries (`retries=0`):** Halts immediately on HTTP `400`, `401`, or `403`.

---

## 1. CLI Quick Reference

```powershell
# List all pending DRAFT posts in Firestore
python -m supervisor.social list --status DRAFT

# Seed the v0.2.0 launch posts (X 4-part thread, LinkedIn Org post, Bluesky 2-part thread) as DRAFTs
python -m supervisor.social seed-launch

# Inspect a specific draft
python -m supervisor.social show <post_id>

# Create a manual draft (repeat --text for X/Bluesky threads)
python -m supervisor.social draft --channel x --text "First tweet" --text "Second tweet"

# Approve a draft (explicit human sign-off required before publish)
python -m supervisor.social approve <post_id> --approver Haggi

# Reject a draft
python -m supervisor.social reject <post_id> --reason "Not needed"

# Publish a single APPROVED post (or all APPROVED posts)
python -m supervisor.social publish <post_id>
python -m supervisor.social publish --all-approved

# Preview approval digest locally
python -m supervisor.social digest --print-only
```

---

## 2. One-Time Platform Credential Setup (~10 Minutes)

All 6 secret containers already exist in GCP Secret Manager (`festive-courier-494116-v7`, `europe-west2`). Use masked PowerShell prompts below so raw secrets never appear in terminal history or chat:

### A. Bluesky (2 Minutes — Easiest First!)
1. In Bluesky (`https://bsky.app`) → **Settings → Privacy and security → App passwords → Add App Password** (e.g. `PaidMCP Publisher`).
2. Store the app password in Secret Manager:
   ```powershell
   $s = Read-Host -AsSecureString "BLUESKY_APP_PASSWORD"; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) | gcloud secrets versions add BLUESKY_APP_PASSWORD --project=festive-courier-494116-v7 --data-file=-
   ```
3. Set `BLUESKY_HANDLE` (e.g. `hgn.industries` or `yourhandle.bsky.social`) when running `publish`.

### B. X / Twitter (Free Tier — 500 Posts/Month)
1. Go to https://developer.x.com → create a Free Project & App → **User authentication settings**: enable **OAuth 1.0a** with **Read and write** permissions.
2. Under **Keys and tokens**, generate **API Key & Secret** (`Consumer Keys`) and **Access Token & Secret** (`Read and write`).
3. Store all 4 secrets in Secret Manager:
   ```powershell
   foreach ($name in @("X_API_KEY","X_API_SECRET","X_ACCESS_TOKEN","X_ACCESS_TOKEN_SECRET")) {
     $s = Read-Host -AsSecureString $name
     [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) | gcloud secrets versions add $name --project=festive-courier-494116-v7 --data-file=-
   }
   ```

### C. LinkedIn (`HGN Industries Ltd` Company Page)
1. Go to https://www.linkedin.com/developers/apps → **Create app** linked to the **HGN Industries Ltd** LinkedIn Company Page.
2. Under **Products**, request **Community Management API** (for `w_organization_social` on the Company Page) or **Share on LinkedIn**.
3. Generate an OAuth 2.0 Access Token with `w_organization_social` scope via the OAuth 2.0 Token Generator tool, and note your numeric Company Page ID from the LinkedIn admin URL (`https://www.linkedin.com/company/<ORG_ID>/admin/`).
4. Store `LINKEDIN_ACCESS_TOKEN` in Secret Manager:
   ```powershell
   $s = Read-Host -AsSecureString "LINKEDIN_ACCESS_TOKEN"; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) | gcloud secrets versions add LINKEDIN_ACCESS_TOKEN --project=festive-courier-494116-v7 --data-file=-
   ```

---

## 3. Publishing Locally Using Secret Manager

Load credentials safely into the current PowerShell session (never persisted to disk) and publish your approved posts:

```powershell
$env:X_API_KEY             = (gcloud secrets versions access latest --secret=X_API_KEY --project=festive-courier-494116-v7)
$env:X_API_SECRET          = (gcloud secrets versions access latest --secret=X_API_SECRET --project=festive-courier-494116-v7)
$env:X_ACCESS_TOKEN        = (gcloud secrets versions access latest --secret=X_ACCESS_TOKEN --project=festive-courier-494116-v7)
$env:X_ACCESS_TOKEN_SECRET = (gcloud secrets versions access latest --secret=X_ACCESS_TOKEN_SECRET --project=festive-courier-494116-v7)
$env:LINKEDIN_ACCESS_TOKEN = (gcloud secrets versions access latest --secret=LINKEDIN_ACCESS_TOKEN --project=festive-courier-494116-v7)
$env:LINKEDIN_ORG_ID       = "<YOUR_NUMERIC_HGN_LINKEDIN_ORG_ID>"
$env:BLUESKY_HANDLE        = "<YOUR_BLUESKY_HANDLE>"
$env:BLUESKY_APP_PASSWORD  = (gcloud secrets versions access latest --secret=BLUESKY_APP_PASSWORD --project=festive-courier-494116-v7)

python -m supervisor.social publish --all-approved
```

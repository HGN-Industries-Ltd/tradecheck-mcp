# HGN Industries Social Pipeline (Option B — Direct Native APIs + Human Approval Gate)

HGN Industries' umbrella social pipeline runs inside Plane 2 (`supervisor/social/`) backed by Firestore (`social_posts` collection) with a **hard `DRAFT → APPROVED → PUBLISHED` human approval gate**. It publishes for **Tariffbench MCP** (`https://mcp.hgn.industries`) and serves as the shared social publisher across future HGN Industries products (such as BidGrade, ForgeGuard, and ConfluenceGuard):

- **Direct native APIs (zero SaaS subscription):** Publishes directly via official X API v2 (OAuth 2.0 PKCE + `offline.access` refresh token rotation; legacy OAuth 1.0a fallback retained for pre-Dec-2026 apps), LinkedIn Organization Posts API (`HGN Industries Ltd` Company Page), and Bluesky ATProto API.
- **Zero hallucinations & zero accidental posting:** Plane 2 (`paidmcp-supervisor`, `03:00 UTC` daily) automatically drafts factual Tariffbench MCP regulatory change summaries whenever live UK FCDO/OFAC sanctions, HMRC UK CBAM 2027, or tariff counts change and emails an approval digest (`[HGN Industries Social (Tariffbench MCP)]`) to `ops@hgn.industries`. Nothing can ever be published without explicit `approve` + `publish`.
- **Zero implicit retries (`retries=0`):** Halts immediately on HTTP `400`, `401`, or `403`.

---

## 1. CLI Quick Reference

```powershell
# List all pending DRAFT posts in Firestore
python -m supervisor.social list --status DRAFT

# Seed the Tariffbench MCP launch posts (X 4-part thread, LinkedIn Org post, Bluesky 2-part thread) as DRAFTs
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

All secret containers already exist in GCP Secret Manager (`festive-courier-494116-v7`, `europe-west2`). Use masked PowerShell prompts below so raw secrets never appear in terminal history or chat:

### A. Bluesky (2 Minutes — Easiest First!)
1. In Bluesky (`https://bsky.app`) → **Settings → Privacy and security → App passwords → Add App Password** (e.g. `HGN Industries Publisher`).
2. Store the app password in Secret Manager:
   ```powershell
   $s = Read-Host -AsSecureString "BLUESKY_APP_PASSWORD"; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) | gcloud secrets versions add BLUESKY_APP_PASSWORD --project=festive-courier-494116-v7 --data-file=-
   ```
3. Set `BLUESKY_HANDLE` (e.g. `hgn.industries` or `yourhandle.bsky.social`) when running `publish`.

### B. X / Twitter (OAuth 2.0 User Context — Required for Apps Created On/After Dec 1, 2026)
1. In the X Developer Console (`https://console.x.com`), open your App → **Keys & Tokens** → **OAuth 2.0 keys → User authentication → Set up**:
   - **App permissions:** `Read and write`
   - **Type of App:** `Web App, Automated App or Bot` (Confidential client)
   - **Callback URI / Redirect URL:** `http://127.0.0.1:8787/callback`
   - **Website URL:** `https://mcp.hgn.industries`
2. Save, then copy your **OAuth 2.0 Client ID** and **Client Secret** into GCP Secret Manager (zero trailing newline):
   ```powershell
   foreach ($name in @("X_OAUTH2_CLIENT_ID","X_OAUTH2_CLIENT_SECRET")) {
     $s = Read-Host -AsSecureString $name
     $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)).Trim()
     [IO.File]::WriteAllText("$env:TEMP\pmcp_sec.tmp", $plain, [Text.UTF8Encoding]::new($false))
     gcloud secrets versions add $name --project=festive-courier-494116-v7 --data-file="$env:TEMP\pmcp_sec.tmp"
     Remove-Item "$env:TEMP\pmcp_sec.tmp" -Force
   }
   ```
3. Run the one-time interactive PKCE login (opens X authorization, captures the localhost callback, and saves `X_OAUTH2_REFRESH_TOKEN` straight into Secret Manager without printing it):
   ```powershell
   $env:X_OAUTH2_CLIENT_ID     = (gcloud secrets versions access latest --secret=X_OAUTH2_CLIENT_ID --project=festive-courier-494116-v7).Trim()
   $env:X_OAUTH2_CLIENT_SECRET = (gcloud secrets versions access latest --secret=X_OAUTH2_CLIENT_SECRET --project=festive-courier-494116-v7).Trim()
   python -m supervisor.social x-auth
   ```
4. When you run `python -m supervisor.social publish`, `XOAuth2Publisher` automatically exchanges `X_OAUTH2_REFRESH_TOKEN` for a fresh Bearer token and writes the newly rotated refresh token back to Secret Manager (`X_OAUTH2_REFRESH_TOKEN`) before posting.
5. Note: Under X's Pay-Per-Use billing (`console.x.com` → **API access → Manage**), load a small prepaid credit balance (and set a spending cap) so `POST /2/tweets` does not return `402 Credits Depleted`.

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
$env:X_OAUTH2_CLIENT_ID     = (gcloud secrets versions access latest --secret=X_OAUTH2_CLIENT_ID --project=festive-courier-494116-v7).Trim()
$env:X_OAUTH2_CLIENT_SECRET = (gcloud secrets versions access latest --secret=X_OAUTH2_CLIENT_SECRET --project=festive-courier-494116-v7).Trim()
$env:X_OAUTH2_REFRESH_TOKEN = (gcloud secrets versions access latest --secret=X_OAUTH2_REFRESH_TOKEN --project=festive-courier-494116-v7).Trim()
$env:LINKEDIN_ACCESS_TOKEN  = (gcloud secrets versions access latest --secret=LINKEDIN_ACCESS_TOKEN --project=festive-courier-494116-v7).Trim()
$env:LINKEDIN_ORG_ID        = "<YOUR_NUMERIC_HGN_LINKEDIN_ORG_ID>"
$env:BLUESKY_HANDLE         = "<YOUR_BLUESKY_HANDLE>"
$env:BLUESKY_APP_PASSWORD   = (gcloud secrets versions access latest --secret=BLUESKY_APP_PASSWORD --project=festive-courier-494116-v7).Trim()

python -m supervisor.social publish --all-approved
```

# FlowForward Engine

Automated prospect discovery for FlowForward AI Consulting. Finds home service SMBs (HVAC, roofing, landscaping, plumbing, and similar trades) across your target markets using the Google Places API and stores them in PostgreSQL. Pest control is out of scope.

## What it does

- **Discovery bot** — queries Google Places for 20 search queries × your target markets, deduplicates by Place ID, and upserts new leads into the database
- **REST API** — serves prospect data to the FlowForward Pipeline dashboard
- **Scheduled cron** — runs discovery automatically every morning at 6am

## Stack

- Node.js + Express
- PostgreSQL
- Google Places API (New)
- Hosted on Railway

---

## Setup

### 1. Clone & install

```bash
git clone https://github.com/kelbyturk50-bot/flowforward-engine
cd flowforward-engine
npm install
```

### 2. Get a Google Places API key

1. Go to [console.cloud.google.com](https://console.cloud.google.com)
2. Create a project → Enable **Places API (New)**
3. Create an API key → copy it

Free tier gives you $200/month credit — enough for ~5,000 searches/day, far more than you'll need.

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:
```
DATABASE_URL=...        # from Railway (see below)
GOOGLE_PLACES_API_KEY=  # your key from step 2
TARGET_MARKETS=Salt Lake City UT,Provo UT,Ogden UT
```

### 4. Deploy to Railway

1. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub repo
2. Select `kelbyturk50-bot/flowforward-engine`
3. Add a **PostgreSQL** plugin (Railway → New → Database → PostgreSQL)
4. Railway auto-sets `DATABASE_URL` — just add your other env vars in the Variables tab
5. Deploy

### 5. Run database migration

In Railway's shell tab (or locally):
```bash
node src/db/migrate.js
```

### 6. Trigger first discovery run

```bash
# Manually (local or Railway shell)
node src/bot/discover.js

# Or via API
curl -X POST https://your-railway-url.railway.app/api/runs/trigger
```

---

## API Reference

Every `/api/*` route returns 503 `{ "error": "api_key_not_configured" }` unless `CRM_API_KEY` is ready (`crmApiKeyReady`: at least 32 characters after trim, with whitespace removed). A ready key requires the `x-api-key` header (or `Authorization: Bearer`). A missing or wrong header is 401. `/api/public/prototypes` is public; the token is the credential.

`FF_DEMO_VIEW_TASK` is env-only and off unless it is `true`, `1`, `yes`, or `on` (trim, then lower case). Do not set it on Railway or Vercel from a change in this repo. While it is off, `GET/POST /api/demo-view-tasks` returns 404 `{ "error": "not_found" }` after the API key check. The view log can still be written. See `AGENTS.md`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Server health check (no key needed) |
| GET | `/api/focus` | Today queue: follow-ups due, best untouched leads, gone-quiet deals, tasks due this week |
| GET | `/api/prospects` | Leads, ranked by fit. Filters: `stage` (list, `open`, `closed`), `tier`, `industry`, `city`, `q`, `min_fit`, `sort`, `limit`, `offset` |
| POST | `/api/prospects` | Add a lead by hand |
| GET | `/api/prospects/stats` | Counts by stage, tier, industry |
| GET | `/api/prospects/meta` | Filter options (stages, industries, cities) |
| POST | `/api/prospects/rescore` | Recompute every fit score |
| GET | `/api/prospects/:id` | Lead with activity log and linked projects |
| PATCH | `/api/prospects/:id` | Update stage, contact info, next step, value, fit boost, notes |
| POST | `/api/prospects/:id/activities` | Log a call, email, meeting or note |
| POST | `/api/prospects/:id/convert` | Mark won and create a linked project |
| DELETE | `/api/prospects/:id` | Remove a lead |
| GET/POST | `/api/projects` | List or create projects (client-linked or internal) |
| GET/PATCH/DELETE | `/api/projects/:id` | One project with its tasks |
| POST | `/api/projects/:id/tasks` | Add a task |
| PATCH/DELETE | `/api/tasks/:id` | Update or remove a task |
| GET | `/api/runs` | Last 20 discovery run logs |
| POST | `/api/runs/trigger` | Manually trigger a discovery run |

## Fit scoring

Every lead gets a 0–100 fit score and an A–D tier, recomputed on boot, after each discovery run, and whenever a scoring input changes. The breakdown is stored in `fit_reasons` and shown in the CRM.

| Factor | Points | Logic |
|---|---|---|
| Industry | 30 | Automation leverage per trade (`src/scoring/config.js`) |
| Pest name | read-time | A company name matching the pest word-boundary pattern keeps its stored score. It is left out of the A-tier list and the drafting queue. The bot will not draft it, send an existing draft, send a follow-up, or restore a discarded draft. Pestana, Compest, and Best are not matches. |
| Size | 25 | Review count as a 2–15 truck proxy; max points at 25–200 reviews |
| Reputation | 10 | Google rating |
| Reachability | 15 | Real website + phone (social-only pages score lower) |
| Location | 10 | In your drive-to cities (`FIT_HOME_CITIES`) |
| Franchise | −20 | National brands / franchises |
| ServiceTitan | −15 | Only when proposal research cached ServiceTitan on the lead (`fsm_detected`). Not a hard exclusion. Jobber and Housecall Pro are not penalized. |
| Your boost | ±20 | Manual adjustment per lead |
| Estimate signals | +2 to +4 each | Cached `prospects.research` only (`ESTIMATE_SIGNAL_POINTS`), and only for an HVAC lead. A stored non-HVAC industry scores 0 even if the company name or category says HVAC. Name and category count only when the industry is empty, and only when that field has an HVAC term and no other trade word. HVAC, Air Conditioning, and combinations such as Plumbing & Heating count. Heating Oil Delivery, Pool Heating, Plumbing alone, and landscaping do not. A verb negation does not count, including one after the phrase. A bare no or without negates only with an optional any, a, an, or the before the phrase. A job ad has to name a comfort advisor, sales advisor, or the same kind of sales role. Missing cache adds 0. |
| Tier cap | ceiling | After the rows above, ServiceTitan and a word-boundary franchise name cannot score above tier B (77). `TIER_CAP_FOR` in `src/scoring/config.js`. The −20 row still uses a substring match. |

Tiers: A ≥ 78, B ≥ 62, C ≥ 47, D below. Tune everything in `src/scoring/config.js`, then hit "Re-rank all leads" in Settings. The tier cap is applied after penalties, the manual boost, and the cached estimate signals. A missing `fsm_detected`, Jobber, and Housecall Pro are not capped.

## CRM frontend (`web/`)

Vite + React app deployed on Vercel. Views: Today, Leads, Pipeline (drag-and-drop), Projects, Settings.

```bash
cd web && npm install && npm run dev   # http://localhost:5173
cd web && npm test                     # Vitest, mocked API, no network
cd web && npm run lint
```

Public chat (`/api/public/chat`, `/api/public/prototypes/:token/chat`) and `GET /api/public/flags` allow only three production CRM origins. `http://localhost:5173` is not one of them. Local dev that calls those routes must use the Vite proxy, so the browser stays on port 5173, or a same-origin page on the API. A browser request from `http://localhost:5173` to `http://localhost:3000` does not receive `Access-Control-Allow-Origin`.

How the CRM tests run is in `web/README.md`.

Deploy: Vercel → Add New Project → import this repo → set **Root Directory** to `web` → deploy. The production CRM hostnames use the built-in API address on `https` with the default port. A non-default port or `http` does not. Preview hostnames do not call an API until `VITE_API_URL` points at a staging API (or someone types an address in Settings). On first open, enter the API key in Settings (stored per device). See `web/README.md`.

--------|------|-------------|
| GET | `/health` | Server health check |
| GET | `/api/prospects` | All prospects (optional `?stage=found&industry=HVAC`) |
| GET | `/api/prospects/stats` | Pipeline counts by stage/industry |
| GET | `/api/prospects/:id` | Single prospect |
| PATCH | `/api/prospects/:id` | Update stage, score, note, brief, outreach |
| DELETE | `/api/prospects/:id` | Remove a prospect |
| GET | `/api/runs` | Last 20 discovery run logs |
| POST | `/api/runs/trigger` | Manually trigger a discovery run |

---

## Proposal bot

Drafting runs **on demand**: on the CRM's **Proposals** page, pick how many and click **Draft**, and the bot takes your top **A-tier** leads (stage `found`, not Pest Control, no proposal yet), researches them, and writes drafts for review. You can also draft for any single lead from its page. Nothing is ever sent until you click **Approve and send**. (Set `PROPOSAL_AUTO_DRAFT=1` to also draft automatically each night at `PROPOSAL_CRON`.)

**Per lead it:**
1. Reads their website (homepage + contact/about/services pages): emails, contact form, socials, and the tools they run (ServiceTitan, Housecall Pro, Jobber, Podium, chat widgets, booking, financing, site builder).
2. Pulls up to 5 Google review texts and hours (Place Details).
3. Has Claude (with a few web searches for the owner's name and socials) write: an analysis for you, a cold email, day-3 and day-10 follow-ups, and a personalized one-page proposal served at `/p/<slug>`.
4. Flags poor fits (franchise, closed, wrong trade) and moves them to *Not a fit*; restore any you disagree with.

**Sending** goes through the Gmail account connected in Settings, using the **Gmail API over HTTPS**, because Railway blocks SMTP on non-Pro plans. The From address is that account's email. Mail still lands in that account's Sent folder and replies in its inbox. Connect it once from the CRM: **Settings → Email sending → Connect Gmail**. Follow-ups go out as replies in the same Gmail thread on weekdays 8am–5pm. Every 15 minutes the bot checks the inbox and stops the sequence when the lead replies, books on Calendly, bounces, or asks not to be contacted (opt-outs are marked do-not-contact). Emails are plain text with one link and a CAN-SPAM footer (your mailing address + opt-out line). (If `GMAIL_USER` + `GMAIL_APP_PASSWORD` are set and Gmail isn't connected, it falls back to SMTP/IMAP, which only works on Railway Pro.)

**Tuning:** edit any draft before sending (the AI's original is kept so edits can be compared), leave 👍/👎 and a note, ask for a rewrite with instructions, and set standing voice rules in **Settings → Proposal voice**. The bot reads your notes, recent feedback, and the last few emails you rewrote before sending on every new draft. The prompt and per-trade playbooks live in `src/proposals/prompt.js`.

### Railway variables

| Variable | Required | Default / notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | From platform.claude.com → API keys |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | to send | OAuth client from Google Cloud (see *Gmail setup* below), then click **Connect Gmail** in the CRM |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | no | SMTP fallback; only works on Railway Pro |
| `SENDER_ADDRESS` | to send | Mailing address for the email footer (a PO box or virtual mailbox works) |
| `SENDER_PHONE` | no | Shown on the one-pager and allowed in signatures |
| `CALENDLY_URL` | no | `https://calendly.com/flowforward50` |
| `PUBLIC_BASE_URL` | no | Where one-pagers are served; set this if you add a custom domain |
| `PROPOSAL_MODEL` | no | `claude-sonnet-5-5` |
| `PROPOSAL_NIGHTLY_COUNT` | no | `5` |
| `PROPOSAL_TIERS` | no | `A` (e.g. `A,B` later) |
| `EXCLUDED_INDUSTRIES` | no | `Pest Control` (skipped by discovery; fit score forced to 0 / tier D) |
| `PROPOSAL_AUTO_DRAFT` | no | off. `1` = also draft automatically each night |
| `PROPOSAL_CRON` | no | `0 3 * * *` (only used when auto-draft is on) |
| `PROPOSAL_WEB_SEARCH` / `PROPOSAL_WEB_SEARCH_MAX` | no | on / `3` searches per lead |
| `PROPOSAL_FETCH_REVIEWS` | no | on (Place Details, 1,000 free/month) |
| `PROPOSAL_MAX_COST` | no | `0.75` USD hard cap per draft |
| `SEND_DAILY_LIMIT` | no | `20` emails/day including follow-ups |
| `FOLLOWUP_DAYS` | no | `3,10` |
| `SEND_HOURS` / `SEND_DAYS` | no | `8,17` / `1,2,3,4,5` |
| `FF_PILOT_ESTIMATE_RECOVERY` | no | Database flag, seeded off. Setting this env var to `true` does not turn the pilot on. The row controls it. A trimmed case-insensitive `false`, `off`, `0`, or `no` forces it off. An empty string or unset uses the row. Env can only force it off |
| `FF_PILOT_LINK_ON_ONEPAGER` | no | Database flag for "Try a live demo" on `/p/:slug`. Same kill switch as the master flag |
| `FF_PILOT_ESTIMATE_SMS` | no | Env-only. On only when the value is exactly `true`. Not stored. Not writable from `PUT /api/flags`. v1 does not send SMS |
| `FF_PILOT_ESTIMATE_LIVE_SEND` | no | Global live-send kill for the paid pilot. Stays env-only (not in `feature_flags`). Sends stay killed unless exactly `true`. CSV intake does not send. See `docs/pilot-csv-intake.md` |
| `PILOT_DEMO_RATE_MAX` / `PILOT_DEMO_RATE_WINDOW_MS` | no | `60` requests / `60000` ms per IP. The IP is the right-most `X-Forwarded-For` hop (`trust proxy` = 1; Railway is one reverse proxy) |
| `PILOT_DEMO_TOKEN_TTL_HOURS` | no | `336` (14 days) |
| `PILOT_DEMO_BASE_URL` | no | Optional origin for the one-pager demo link. Unset = relative path |

### Gmail setup (one time, ~15 minutes)
1. [console.cloud.google.com](https://console.cloud.google.com) → create a project (e.g. "FlowForward").
2. **APIs & Services → Library** → enable **Gmail API**.
3. **Google Auth platform → Branding → Get started**: app name "FlowForward", your Gmail address as the support email, audience **External**, contact email, agree, Create.
4. **Audience → Publish app** (move it to *In production*). Apps left in *Testing* lose access every 7 days. It stays unverified, which is fine for your own account.
5. **Clients → Create client** → type **Web application** → under *Authorized redirect URIs* add `https://<your-railway-domain>/oauth/google/callback` (shown in CRM Settings) → Create. Copy the client ID and secret.
6. Railway → Variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Redeploy.
7. CRM → Settings → **Connect Gmail** → sign in as the Gmail account you will send from → on "Google hasn't verified this app" click **Advanced → Go to FlowForward** → allow both Gmail permissions.

### Endpoints

| Method | Path | |
|---|---|---|
| GET | `/api/proposals?view=review\|out\|replied\|flagged\|closed` or `?prospect_id=` | Lists |
| GET | `/api/proposals/summary` | Counts, setup problems, spend, sends today |
| POST | `/api/proposals` `{prospect_id, instructions}` | Draft one now (any tier, ~1 min) |
| GET/PATCH | `/api/proposals/:id` | Full proposal + versions + rendered email / edit copy, feedback |
| POST | `/api/proposals/:id/send` | Approve and send the first email |
| POST | `/api/proposals/:id/regenerate` `{instructions, fresh_research}` | New version |
| POST | `/api/proposals/:id/stop` · `/replied` · `/discard` · `/restore` | Sequence control |
| GET/POST | `/api/proposals/runs` · `/runs/trigger` | Drafting run history / draft N now |
| GET/PUT | `/api/proposals/settings` | Voice notes |
| POST | `/api/proposals/check-inbox` | Check replies + send due follow-ups now |
| GET/POST | `/api/proposals/gmail/status` · `/gmail/connect` · `/gmail/disconnect` | Gmail connection |
| GET | `/oauth/google/callback` | Google sign-in return (public) |
| GET | `/api/flags` | List server feature flags. Each item has `name`, `enabled`, `effective`, `env_forced_off`, `updated_at`, `updated_by`, `writable`, `source` (`db` or `env`). 503 `api_key_not_configured` when `crmApiKeyReady()` is false: unset, empty, spaces-only, or fewer than 32 characters after trim and dropping every whitespace character (inner spaces count). A ready key still needs the API-key header (401 if it is missing or wrong). The same 503 applies to every other `/api` route when the key is not ready, including `/api/inbox` and its send route |
| PUT | `/api/flags/:name` | `{ "enabled": true\|false }` returns `{ "flag": ... }`. Same 503 `api_key_not_configured` as GET when `crmApiKeyReady()` is false, and nothing is written. Unknown name is 400 `unknown_flag`. `FF_PILOT_ESTIMATE_SMS` and `FF_CAMPAIGN_OPEN_PIXEL` are 400 `flag_not_writable`. `FF_PILOT_ESTIMATE_LIVE_SEND` is not listed and is the same 400 `unknown_flag`. A non-boolean `enabled` is 400 `invalid_body`. A kill switch of `false`, `off`, `0`, or `no` still stores the row and the response has `effective: false` and `env_forced_off: true`. Concurrent writes to one flag are last-write-wins |
| GET | `/p/:slug` | Public one-pager (`?preview=1` doesn't count a view). "Try a live demo" only when both pilot flags are effectively on, `CRM_API_KEY` is at least 32 characters, and an active demo generation exists. The page recomputes that token and does not insert a row. A revoked proposal, discarded included, gets no link |
| POST | `/api/proposals/:id/demo-token` | Mint or rotate a demo token (API key). Bumps generation and revokes the previous active row. 503 `api_key_not_configured` when the key is not ready. 404 when the key is ready and the master flag is off, or `pilotReady()` is false. No public mint route. Rotating `CRM_API_KEY` does not revoke links already issued (lookup is by hash); this mint is what makes `/p/:slug` recompute a link after a rotation |
| POST | `/api/proposals/:id/demo-token/revoke` | Revoke active demo tokens and set `proposals.demo_revoked_at` so `/p/:slug` will not derive another. Also required when `CRM_API_KEY` or a demo link leaked: rotating the key leaves already-issued links returning 200 until they expire or this revoke runs |
| GET | `/demo/estimate-recovery/:token` | Synthetic demo JSON. 404 when the master flag is off, or the token is unknown, expired, revoked, or malformed. `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`, per-IP rate limit on the right-most trusted hop |
| POST | `/demo/estimate-recovery/:token/events` | `{ "type": "demo_view" }` and the other allowlisted step types. Same token, flag, and rate-limit gates |
| POST | `/api/pilot/estimate-recovery/customers` | Create a pilot shop. `live_send_enabled` stays false. 503 `api_key_not_configured` when `CRM_API_KEY` is not ready. 404 when the key is ready and `FF_PILOT_ESTIMATE_RECOVERY` is off. See `docs/pilot-csv-intake.md` |
| POST | `/api/pilot/estimate-recovery/customers/:id/estimates` | CSV of open estimates. Upserts on source estimate id. 503 `api_key_not_configured` when the key is not ready. 404 and no write when the key is ready and the master flag is off |
| GET | `/api/pilot/estimate-recovery/customers/:id/estimates` | Export that customer's estimates (`?format=csv` for CSV) |
| DELETE | `/api/pilot/estimate-recovery/customers/:id/estimates` | Delete that customer's estimates. Deleting the customer row cascades estimates and keeps opt-out rows |

## Target markets

Edit `TARGET_MARKETS` in your `.env` file. Format: `City State` (comma-separated).

Default: Utah County + Salt Lake Valley

## Industries tracked

16 search queries. HVAC (6) and plumbing (4) are the majority. One query each for electrical, roofing, landscaping, cleaning, painting, and general contractors. Gutters and windows are not searched. Pest control is out of scope.

Edit `src/bot/industries.js` to add or remove.

---

## Local development

```bash
npm run dev     # start server with nodemon
npm run bot     # run discovery manually
npm run migrate # apply schema
```

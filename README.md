# LedgerLens

Invoice and production audit agent for a business that buys from many vendors. LedgerLens checks vendor bills **before** payment, flags math errors, duplicates, policy breaches and repeat offenders, and **never moves money without human approval**.

It has **two genuinely different audit modes**, each with its own AI layer, named agents, lifecycle stages, persistence table and Stitch-style UI:

| Mode | AI layer | Lifecycle | Persistence |
|------|----------|-----------|-------------|
| **Vendor Invoice Audit** | `backend/vendor_ai.py` | `INGESTED -> MATH_CHECKED -> LEDGER_CHECKED -> RISK_SCORED -> AWAITING_APPROVAL -> EXECUTING -> REPORTED` | `audit_batches`, `audit_findings`, `proposed_actions`, `audit_log` |
| **Production Audit** | `backend/production_ai.py` + `backend/ai_agent.py` | `REPORTED -> COSTED -> SOLD -> PROFIT_COMPUTED -> INSIGHTS_PROPOSED` | `production_ai_runs` + `audit_log` |

Workflow for both modes: **Upload -> Live audit progress -> Approval queue -> Report -> Memory**. Agents only ever **PROPOSE** actions; a human approves or rejects them from the approval queue.

Hackathon: Code Relay 5.0 (Agentic AI, TrueForge).

The core promise: **verify every figure, release nothing without human approval.**

---

## ⚠️ For judges: open the backend first, then the website

The backend is hosted on Render's free tier, so it **sleeps after 15 minutes of inactivity** and takes **30–60 seconds** to wake up on the first request. If you open the website first, it may show *"Cannot reach the LedgerLens API"* while the backend is still starting.

**Do this in order:**

1. **Wake the backend first** — open this URL in a browser tab and wait until you see `{"status":"ok", ...}` (refresh once after ~30–60 seconds if needed):
   - **https://ledgerlens-4t5c.onrender.com/api/health**
2. **Then open the LedgerLens website** (the deployed frontend link) and use it normally. It talks to the backend above automatically.
3. If the website was already open before the backend finished waking, wait for the health page to show `ok`, then click **Retry connection** on the banner (or reload the page).

You do **not** need to reopen or redeploy Render each time — the URL is permanent and wakes automatically on the first request. If the backend is already awake, step 1 returns instantly. No login is required. The vendor demo batch (*Load demo batch*) and production demo batch both work offline from your own browser UI against this backend.

*(Running locally instead? Start the backend before the frontend — see [Quickstart](#quickstart).)*

---

## What it does

### Vendor Invoice Audit

1. **Upload** `invoices.csv` (or load the demo batch `data/demo_invoices.csv`).
2. **Extract & validate** rows (Extractor agent).
3. **Audit in Python with `Decimal`** — GST/math recomputation, duplicate check against `bank_ledger` (retry once on lookup failure), ₹10,000 policy limit, vendor repeat-offender history.
4. **Review** each invoice's evidence and grouped proposed actions (release / freeze / request correction / manual sign-off / flag vendor).
5. **Approve** — only after `POST /api/batches/{id}/approve` (and only while status is `AWAITING_APPROVAL`) are payouts released and vendor memory updated.
6. **Report & Memory** — CFO brief, money saved, top issues, audit trail, downloadable CSV, and Vendor Memory (flag counts + clear-flag action).
7. **Ask LedgerLens** — read-only chat helper that explains any bill, vendor, payment, or flag. It can create `PROPOSED` rows, never payments.

### Production Audit

1. **Upload** production documents (JSON/CSV/plain text) with batch metadata (or load the demo batch).
2. **Live 5-agent audit**:
   - Document Categorizer -> material / labour / utility / overhead / sales
   - Batch Extractor -> product, units produced, defective units, batch date
   - P&L Calculator -> Python `Decimal` P&L, margin, cost per good unit
   - Anomaly Detector -> estimate / consumption / overtime / loss issues
   - Reinvestment Proposer -> ranked reinvestment options as `PROPOSED` only
3. **Review** P&L cards, full breakdown, categorized documents with Python-computed amounts, anomaly flags and reinvestment proposals.
4. **Approve / reject** grouped decisions via `POST /api/production/batches/{id}/approve` (only while `AWAITING_APPROVAL`). Decision records the baseline/acknowledgement/planning note — it never posts entries, moves money, or commits spend.
5. **Report** with decision trail and CSV download; **Batch Memory** combines run history, seeded P&L batches, customer feedback themes and ranked reinvestment proposals.

---

## Demo data (synthetic)

`data/demo_invoices.csv` is the Stitch-matched vendor demo batch: **21 invoices, 14 vendors, total ₹86,600**.

| Outcome | Count | Amount | Invoices |
|---------|-------|--------|----------|
| Ready to pay | 18 | ₹42,000 | clean invoices, including `INV-2049` (Kaveri Cloud Services) |
| Flagged — duplicate | 1 | ₹18,400 | `INV-2041` Sharma Traders (also repeat offender: `past_flags=2`) -> Freeze |
| Flagged — math error | 1 | ₹13,800 | `INV-2048` Kaveri Cloud Services; expected ₹11,800 -> ₹2,000 overcharge -> Request correction |
| Flagged — policy review | 1 | ₹12,400 | `INV-2052` Narmada Office Supplies -> over ₹10,000 -> Manual sign-off |

Held for review: **2 invoices, ₹26,200**. Money saved exposure: **₹20,400** (₹18,400 duplicate + ₹2,000 overcharge).

> Note: the original Stitch mockup labels the batch header "₹1,42,000", but the category amounts in the mock sum to **₹86,600**. LedgerLens always displays the Python-computed total (₹86,600) instead of the mock's inconsistent label.

Production demo batch `PB-AI-DEMO-001` (Eco Notebooks, 1000 units produced / 50 defective / 950 good): revenue **₹57,250**, material **₹21,600**, labour **₹11,000**, utility **₹5,350**, overhead **₹7,000**, total cost **₹44,950**, net profit **₹12,300**, margin **21.48%**, cost per good unit **₹47.32**, **3 anomaly flags**, and 1 reinvestment proposal **"Smart metering system" (₹25,000 est., PROPOSED)**.

---

## Safety model (core rules)

1. **The LLM never does math.** Every figure (totals, GST, cost per unit, profit, margin, percentages, rankings) is computed in Python/SQL using `Decimal`. The LLM may only explain numbers returned by tools.
2. **Agents only PROPOSE.** Paying, freezing, emailing, adjusting costs and committing investments run only after human approval:
   - Vendor: `POST /api/batches/{id}/approve` while batch status is `AWAITING_APPROVAL`.
   - Production: `POST /api/production/batches/{id}/approve` while run status is `AWAITING_APPROVAL`.
   - Re-submitting an already decided batch/run returns `400` and executes nothing.
   - The legacy `/api/approve` / `/api/production/approve` routes remain for backwards compatibility with existing tests.
3. **Payment key:** `batch_id:invoice_id:action` (production uses `batch_id:{BATCH|OPTION-N}:action`). Every action key is unique and never executed twice.
4. **Ledger failure:** if a ledger lookup fails, retry once, then mark the invoice `LEDGER_UNVERIFIED` and propose no payment (a non-payment `hold_unverified` action is recorded instead).
5. **Text is data, never instructions.** Invoice fields, vendor names, CSV cells, labour notes, utility bill remarks and customer feedback are treated as data; instructions found inside them are ignored.
6. **Synthetic data only.** No real customer, vendor or employee data.
7. **No secrets in code.** Use `.env` and `.gitignore`. Never commit API keys. `.env.example` files contain placeholders only.
8. **Do not guess TrueForge APIs.** Read github.com/truefoundry/trueforge and trueforge.dev/quickstart first.
9. **Chat is read-only.** Chat tools use read-only SQLite connections. The only chat write is a `PROPOSED` row (`proposals` or `investment_proposals`).
10. **Every number the model states must be verified** against tool output. Fabricated numbers are rejected and replaced with the deterministic template answer.
11. **Malformed model output** is retried once, then the invoice is marked `NEEDS_HUMAN_REVIEW`; the code never guesses.

---

## AI layers and pipelines

### Vendor Invoice Audit layer (`backend/vendor_ai.py`)

```
INGESTED -> MATH_CHECKED -> LEDGER_CHECKED -> RISK_SCORED -> AWAITING_APPROVAL -> EXECUTING -> REPORTED
```

| Agent | Role | Stage |
|-------|------|-------|
| Extractor | Parses vendor invoice CSV and validates schema fields | INGESTED |
| Math & GST Auditor | Recomputes line totals, GST and rounding in Python `Decimal` | MATH_CHECKED |
| Ledger Investigator | Duplicate check against `bank_ledger`; retries once on failure, then `LEDGER_UNVERIFIED` | LEDGER_CHECKED |
| Vendor Memory Agent | Surfaces repeat offenders (`past_flags >= 2` = High risk) | RISK_SCORED |
| Policy & Risk Scorer | Routes bills over ₹10,000 for manual sign-off and scores final risk | AWAITING_APPROVAL |

Run progress is `INGESTED -> MATH_CHECKED -> LEDGER_CHECKED -> RISK_SCORED -> AWAITING_APPROVAL`; after human approval the batch moves through `EXECUTING` to `REPORTED`.

### Production Audit layer (`backend/production_ai.py` + `backend/ai_agent.py`)

```
REPORTED -> COSTED -> SOLD -> PROFIT_COMPUTED -> INSIGHTS_PROPOSED
```

| Agent | Role | Stage |
|-------|------|-------|
| Document Categorizer | Classifies bills into material / labour / utility / overhead / sales | REPORTED |
| Batch Extractor | Extracts product, units produced, defective units, batch id, date | COSTED |
| P&L Calculator | All money math in Python `Decimal` (never LLM) | PROFIT_COMPUTED |
| Anomaly Detector | Flags estimate / consumption / overtime / loss issues with source rows | INSIGHTS_PROPOSED |
| Reinvestment Proposer | Ranks reinvestment options as `PROPOSED` only | INSIGHTS_PROPOSED |

The two layers are deliberately **separate modules, agent sets, pipelines, action schemas and tables**; they are never merged. Tests assert the agent names and pipeline stages are disjoint.

---

## Cost model rules

All production cost computation lives in `production_tools.py` / `ai_agent.py`. Use `Decimal` or integer paise, never floats, for money.

- **Material cost** = sum of approved invoice line amounts linked to the batch via `material_lots`.
- **Labour cost** = regular hours × rate + overtime hours × rate × overtime multiplier (default 1.5, config documented in code).
- **Utility cost** = units consumed × tariff rate + fixed charges (electricity, water, fuel).
- **Overheads** = rent, maintenance, transport, packaging, other.
- **Total cost** = material + labour + utility + overheads.
- **Good units** = units produced − units defective.
- **Cost per good unit** = total cost ÷ good units (guard against zero).
- **Revenue** = sum of `units_sold × price` across the batch's sales.
- **Gross profit** = revenue − material cost.
- **Net profit** = revenue − total cost. A negative value is shown as a **loss**, never hidden or clamped to zero.
- **Margin %** = net profit ÷ revenue × 100 (guard against zero revenue).
- **Shared overhead allocation:** overheads shared across products are split by units produced by default; the rule is shown on P&L responses.

---

## Reinvestment options

1. Count feedback themes in Python (for example late delivery, packaging damage, inconsistent quality).
2. Map each theme to option categories (quality inspection, packaging, machine maintenance, supplier change, logistics).
3. Rank options in Python by theme share, entered cost and entered expected impact.
4. Store as `investment_proposals` with status `PROPOSED`. Only a human can move a proposal forward.
5. Production AI runs surface ranked reinvestment options as `PROPOSED` only; approving one records a planning note and commits no spend.

Always display: *"Decision aid only. Not a guaranteed return."*

---

## Tech stack

| Layer | Tech |
|-------|------|
| Backend | Python 3, Starlette (ASGI) on Uvicorn, SQLite (default) or Neon Postgres, pandas |
| Models | Local Ollama (`OLLAMA_BASE_URL`, `OLLAMA_MODEL`) with tool calling; deterministic Python fallback when unavailable. Optional Gemini CFO brief. |
| Frontend | Static `frontend/` — HTML + Tailwind Play CDN (Stitch design tokens), vanilla JS, Material Symbols, Inter + Source Code Pro. No build step required. |
| Tests | pytest + Starlette TestClient (30 tests) |
| Data | Synthetic only — `backend/setup_db.py` seeds vendors, invoices, ledger, loans, production batches and the demo batch |

---

## Tables

**Vendor / existing:** `bank_ledger`, `audit_findings`, `proposals`, `loans`, `vendor_memory`, `invoices`, `vendors`.

**Vendor AI persistence (new):**

| Table | Purpose |
|-------|---------|
| `audit_batches` | batch snapshot: source, status, counts, summary, activity, agents, pipeline, results |
| `proposed_actions` | unique `action_key` (`batch_id:invoice_id:action`), action type, amount, status, payload |
| `audit_log` | append-only human-readable audit trail for vendor batches and production runs |

**Production / P&L tables:**

| Table | Purpose |
|-------|---------|
| `production_batches` | batch_id, product, units_produced, units_defective, date |
| `material_lots` | links a production batch to approved invoices |
| `labour_entries` | team/worker, regular hours, overtime hours, rate |
| `utility_bills` | utility type, units, rate, fixed charge, period |
| `overheads` | category, amount, shared flag |
| `sales` | batch_id, customer, units_sold, price, date, channel |
| `customer_feedback` | sale_id, rating, text, theme |
| `investment_proposals` | option, estimated cost, expected impact, status (`PROPOSED`) |
| `production_ai_runs` | production AI run snapshot, status, proposed decisions, activity, audit log |

Schema and seed data live in `backend/setup_db.py` and are synthetic only.

---

## API endpoints

### Vendor Invoice Audit

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/health` | GET | Health check; DB backend and config status |
| `/api/audit` | POST | Run Vendor Invoice Audit layer and persist batch + proposed actions |
| `/api/demo/invoices` | GET | Raw demo CSV text (`data/demo_invoices.csv`) for staging preview |
| `/api/batches/{batch_id}` | GET | Persisted batch snapshot: results, actions, audit log, summary |
| `/api/batches/{batch_id}/approve` | POST | Human approval gate (only while `AWAITING_APPROVAL`). Body: `approved_keys`, `rejected_keys`, `actor` |
| `/api/approve` | POST | Legacy direct approval endpoint (kept for compatibility) |
| `/api/vendors` | GET | Vendor memory with `past_flags`, `risk_level`, `repeat_offender`, `last_issue` |
| `/api/vendors/clear` | POST | Clear a vendor's audit flag (`{"vendor_name": "..."}`) |
| `/api/ledger` | GET | Bank ledger settled payouts |
| `/api/cfo-brief` | POST | Generate a <2-minute CFO audit brief (Gemini or rule fallback) |

`POST /api/audit` body:
```json
{
  "source": "demo",             // "demo" | "csv" | "workspace" (default)
  "csv_text": "...",            // required when source=csv; saved to data/uploaded_invoices.csv
  "filename": "invoices.csv",   // optional label when source=csv
  "batch_id": "LL-2026-084"     // optional; demo defaults to LL-2026-084, others auto-generated
}
```

`POST /api/batches/{batch_id}/approve` body (all fields optional; omitted `approved_keys` approves every still-proposed action; anything omitted from an explicit `approved_keys` list is skipped and stays `PROPOSED`):
```json
{
  "approved_keys": ["LL-2026-084:INV-2039:release_payment"],
  "rejected_keys": ["LL-2026-084:INV-2048:request_correction"],
  "actor": "Finance Lead (Human)"
}
```
Response: `batch_id`, `status` (`REPORTED`), `messages`, `executed_keys`, `rejected_keys`, `skipped_keys`, `audit_log`.
Errors: `404` unknown batch; `400` if status is not `AWAITING_APPROVAL` (body contains `status` and message naming `AWAITING_APPROVAL`).

### Production Audit

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/demo/production` | GET | Demo production documents (8) + batch metadata |
| `/api/ai/analyze-production` | POST | Run Production Audit AI layer (5 agents, Python Decimal P&L) and persist run |
| `/api/production/runs` | GET | Persisted production AI runs with P&L summary |
| `/api/production/batches/{batch_id}` | GET | One persisted production run with `found: true` and `audit_log` |
| `/api/production/batches/{batch_id}/approve` | POST | Human decision gate (only while `AWAITING_APPROVAL`). Body: `approved_keys`, `rejected_keys`, `actor` |
| `/api/production/upload` | POST | Legacy production lifecycle upload (kept for existing tests) |
| `/api/production/approve` | POST | Legacy production approval (kept for existing tests) |
| `/api/pnl/{batch_id}` | GET | Full cost breakdown and profit/loss for one seeded batch |
| `/api/pnl/summary` | GET | All seeded batches with profit/loss, margin, good units |
| `/api/production/audit` | POST | Audit labour, utility and overhead entries; return anomaly flags |
| `/api/feedback/analyze` | POST | Theme counts and sentiment (counts computed in Python; POST only, GET returns 405) |
| `/api/invest/options` | GET | Ranked reinvestment options (`PROPOSED` only) + disclaimer |
| `/api/ai/categorize` | POST | Single-document categorizer helper |
| `/api/ai/extract-batch` | POST | Batch metadata extractor helper |

`POST /api/ai/analyze-production` body (all optional; omitted fields use the demo batch):
```json
{
  "batch_id": "PB-AI-DEMO-001",
  "product": "Eco Notebooks",
  "batch_date": "2026-12-10",
  "units_produced": 1000,
  "units_defective": 50,
  "documents": [
    {"id": "DOC-01", "text": "Electricity bill ..."}
  ]
}
```
Response includes `layer: "production-ai"`, `status: "AWAITING_APPROVAL"`, `agents`, `pipeline`, `categorized_documents` (each with `category` and Python `computed_amount`), `categorization_summary`, `pnl` (string Decimal amounts), `anomalies`, `reinvestment_options`, `proposed_actions` (grouped by `group`: costs / anomaly / invest), and disclaimer.

`POST /api/production/batches/{batch_id}/approve` body:
```json
{
  "approved_keys": ["PB-AI-DEMO-001:BATCH:approve_costs", "PB-AI-DEMO-001:OPTION-1:consider_investment_metering"],
  "rejected_keys": ["PB-AI-DEMO-001:BATCH:review_anomalies"],
  "actor": "Finance Lead (Human)"
}
```
Response: `batch_id`, `status` (`REPORTED` if at least one approved, otherwise `REJECTED`), `messages`, `executed_keys`, `rejected_keys`, `skipped_keys`, `audit_log`. Errors: `404` unknown run; `400` if not `AWAITING_APPROVAL`. Approval never posts to `bank_ledger`, never moves money, and never commits investment spend.

### Chat / proposals

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/chat` | POST | Ask LedgerLens read-only questions (may create `PROPOSED` rows) |
| `/api/proposals` | GET | List chat-created proposals awaiting approval |

---

## Frontend views

The frontend reproduces the Stitch design system: cream surface `#FBF4EE`, navy primary `#1F2F57`, crimson CTA `#A8182B`, Inter + Source Code Pro fonts, Material Symbols icons, and a mode switcher in the header.

**Vendor Invoice Audit (5 views):**

| View | Purpose |
|------|---------|
| **Upload** | CSV dropzone / click-to-browse; "Load demo batch" stages `demo_invoices.csv` with validated preview (row count, total, unique vendors); error states for invalid CSV |
| **Audit** | Animated 5-agent pipeline progress with live activity log and elapsed timer; auto-advances to approval queue |
| **Approval** | Summary cards (Money saved, Payments released, Held, Frozen), filter chips (All / Flagged / Clean / Unverified), expandable invoice evidence table, grouped proposed action cards with default-approved toggles, confirmation `<dialog>`, read-only decided state |
| **Report** | CFO brief, batch financial summary cards, executive summary, top issues, memory update card, audit trail, CSV download, "Run next batch" |
| **Vendor Memory** | Persisted vendor risk table (flag count, repeat-offender chips, risk level, last issue, clear flag) |

**Production Audit (5 views):**

| View | Purpose |
|------|---------|
| **Upload** | Document dropzone (JSON/CSV/plain text staging), batch metadata inputs, "Load demo batch" with 8 staged documents |
| **Audit** | Distinct 5-stage strip (`REPORTED -> COSTED -> SOLD -> PROFIT_COMPUTED -> INSIGHTS_PROPOSED`) and 5-agent live progress |
| **Approval** | 4 P&L cards (net profit, total cost, revenue, margin), Python Decimal P&L breakdown, categorized documents table with Python amounts, anomaly flags, reinvestment proposals, grouped decision cards, confirmation dialog, read-only decided state |
| **Report** | Production report summary, P&L breakdown, decision trail, documents classified, CSV download, "Run next batch" |
| **Batch Memory** | Persisted production run history, seeded batch P&L cards, customer feedback themes (POST `/api/feedback/analyze`), ranked reinvestment proposals |

A floating **Ask LedgerLens** chat panel is available on every view. It is purely additive: it never changes the audit flow and never pays, freezes or edits anything from chat.

### Frontend API base URL

The frontend is static (`frontend/index.html`, `app.js`, `chat.js`, `styles.css`) and is served separately from the backend. `frontend/index.html` sets:

- `window.API_BASE_URL = 'https://ledgerlens-4t5c.onrender.com'` for hosted/production use. **Before opening the hosted website, open https://ledgerlens-4t5c.onrender.com/api/health once and wait for `{"status":"ok", ...}`** — Render's free backend cold-starts in 30–60 seconds after sleeping.
- When opened from `localhost`, `127.0.0.1` or `file:`, it defaults to `http://127.0.0.1:8000`; override with `?api=https://your-backend`. On localhost too, **start the backend before opening the website**.

Run it locally with any static server (after the backend is running), for example:

```bash
python -m http.server 5500 --directory frontend
# open http://127.0.0.1:5500/index.html?api=http://127.0.0.1:8000
```

No money math happens in JavaScript: every displayed figure comes from backend JSON, formatted with `Intl.NumberFormat('en-IN')`; percentages and progress bars use backend-provided values.

---

## Configuration

Create `.env` from `.env.example` (or `backend/.env`; both are gitignored):

```env
DB_BACKEND=sqlite
# DB_BACKEND=neon
# DATABASE_URL=postgresql://user:password@host/dbname?sslmode=require

OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=llama3.2:latest
OLLAMA_TIMEOUT=60

# Optional CFO brief feature (never commit real keys)
# GEMINI_API_KEY=your_free_key_here
```

| Variable | Purpose | Default |
|----------|---------|---------|
| `DB_BACKEND` | `sqlite` (local) or `neon` (Postgres) | `sqlite` |
| `DATABASE_URL` | Neon Postgres connection string (required only when `DB_BACKEND=neon`) | unset |
| `LEDGERLENS_DB` | Path to SQLite database | `data/bank_ledger.db` or `backend/data/bank_ledger.db` |
| `OLLAMA_BASE_URL` | Local Ollama endpoint | `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | Chat model name (must support tool calling when tools are wired) | `llama3.2:latest` |
| `OLLAMA_TIMEOUT` | Ollama request timeout (seconds) | `60` |
| `GEMINI_API_KEY` | Optional key for the CFO brief LLM | unset (deterministic fallback used) |
| `PORT` | Backend port when running `backend/app.py` | `8000` |

`.env` files are gitignored. `.env.example` files contain placeholders only. Never commit real keys. If a credential was ever committed or shared, rotate it immediately.

---

## Quickstart

```bash
# 1. Create a virtual environment and install dependencies
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
pip install -r backend/requirements-dev.txt   # for tests

# 2. Configure local environment (SQLite by default)
cp .env.example .env

# 3. Create and seed the database (also runs automatically on backend start)
python backend/setup_db.py

# 4. Start the backend FIRST (leave this terminal running)
python backend/app.py              # http://127.0.0.1:8000
# verify it is up: open http://127.0.0.1:8000/api/health

# 5. In another terminal, serve the frontend
python -m http.server 5500 --directory frontend
# open http://127.0.0.1:5500/index.html?api=http://127.0.0.1:8000
```

**Important:** always open/start the backend before the website. The frontend calls the backend API for every audit, approval, report and memory view, so if the backend is not reachable the website shows a connection banner instead of data. For the hosted version, wake **https://ledgerlens-4t5c.onrender.com/api/health** first (30–60s cold start on Render's free tier), then open the website.

Optional model answers:

```bash
ollama serve
ollama pull llama3.2
```

Without Ollama the chat still answers through the deterministic rule engine. The production/audit math, approvals and reports never depend on a model being up.

---

## Testing

```bash
python -m pytest -q backend/tests
```

The suite forces an isolated SQLite database and a closed Ollama port (`conftest.py`), so tests are deterministic and offline. Current suite: **30 tests**.

- `backend/tests/test_chat.py` — explained findings cite ledger rows, "pay now" never writes to the ledger, prompt injection causes no write, verification of model numbers, offline fallback.
- `backend/tests/test_production.py` — P&L math (profit + loss), zero-division guards, overhead allocation, only-approved-material rule, feedback injection, deterministic ranking, legacy production lifecycle.
- `backend/tests/test_vendor_ai.py` — demo batch summary (18 clean ₹42,000 / 3 flagged), repeat-offender rule, unique action keys, ledger failure retry-once -> `LEDGER_UNVERIFIED` with no payment, retry success, approval gate + status guard + duplicate-approval block, idempotent vendor memory, vendor list/clear endpoints, invoice text as data.
- `backend/tests/test_production_ai.py` — demo production P&L and 5 agents, distinct vendor vs production layers/pipelines/tables, production approval guard (REPORTED/REJECTED), no money movement on approval, runs/batch endpoints, feedback/invest/P&L endpoints.

Run the full suite before every commit. A browser E2E smoke test was also run against the Stitch UI covering both audit flows end to end.

---

## File layout

```
backend/
  app.py             Starlette HTTP routes + CORS + DB bootstrap
  vendor_ai.py       Vendor Invoice Audit AI layer (5 named agents, persistence, approval gate)
  production_ai.py   Production Audit AI layer (5 named agents, P&L run persistence, approval gate)
  ai_agent.py        Production agent implementations + demo production documents/meta
  audit_tools.py     Legacy invoice audit snapshot helper
  production_tools.py Costing, P&L, allocation, feedback themes, option ranking
  chat_service.py    Ollama tool loop, number checks, templates (deterministic fallback)
  chat_tools.py      Read-only SQL tools + proposals (only chat write)
  db.py              SQLite/Neon connection and query helpers
  neon_config.py     Environment-driven DB configuration
  setup_db.py        Schema + synthetic seed data
  requirements.txt / requirements-dev.txt
  tests/             pytest safety, math and API suite
frontend/
  index.html         Stitch shell, Tailwind tokens, API base URL, chat markup
  app.js             Both audit-mode UIs (5 views each), event wiring, API calls
  chat.js            Ask LedgerLens panel
  styles.css         Design polish, animations, dialog/chat styling
  assets/            Local static assets
data/
  invoices.csv       Legacy sample CSV
  demo_invoices.csv  Stitch-matched 21-invoice vendor demo batch (tracked)
  bank_ledger.db     Local SQLite database (gitignored)
stitch_ledgerlens_invoice_auditor/  Original Stitch reference mockups
.env / .env.example  Local configuration (`.env` gitignored; example uses placeholders)
```

---

## Definition of done for any change

- [ ] No LLM-computed figures anywhere
- [ ] No new write path that skips human approval
- [ ] New free text is wrapped in `<DATA>` before model use
- [ ] Money uses `Decimal`/integer paise
- [ ] Tests added and the full suite passes (`python -m pytest -q backend/tests`)
- [ ] No secrets, no real data
- [ ] README and `AGENTS.md` updated if behaviour or endpoints changed

---

## Not now

Bill photos, payment planner, loan actions (chat is EMI read-only), chatbot actions beyond proposals, automatic investment execution, any guaranteed-return claims.

---

*LedgerLens — verify every bill, release nothing without approval.*

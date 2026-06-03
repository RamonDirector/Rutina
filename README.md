# grey-market-detector

**Unauthorized Reseller Detection & Evidence System — Proof of Concept**

Detects ASICS offers from **unauthorized resellers** on a marketplace, resolves
the **real legal entity** behind each offer, and produces **defensible,
reproducible evidence**. Built in TypeScript/Node, runs locally on free tiers.

> ASICS operates a Selective Distribution Policy (SDP): only authorized
> retailers may sell in the EEA / UK / Switzerland. An external agency
> (Corsearch) monitors four marketplaces; product is suspected to be leaking
> onto marketplaces outside that scope (Rozetka, eMAG, Empik, AliExpress, Temu).
> This is an internal alternative: catch the offers the agency doesn't, prove
> who's behind them, and (later) trace genuine grey-market goods back to the
> authorized account that's leaking stock.

**The core idea:** this is an **entity-resolution engine, not a name-matcher.**
Storefront names rarely match the account-base name — often deliberately, because
resellers hide. Identity is resolved on **hard identifiers** (VAT, registration
number, address) first; the storefront name is the weakest, last-resort signal.

---

## Quick start (sample mode — €0, no API key, fully offline)

```bash
npm install

# Step 0 — import + version the authorized account base
npm run import:accounts            # uses data/sample-accounts.csv

# Steps 1→5 — ingest, extract, classify, case, report
npm run scan:sample                # scans data/sample-listings.json

# open the generated report
open out/report-*.html             # macOS  (use xdg-open on Linux)
```

The sample run scans 12 ASICS offers and produces: **4 authorized, 7
unauthorized, 1 review**, with a manager HTML report. Running it twice produces
**identical** decisions — the replicability gate.

---

## CLI

```bash
tsx run.ts import-accounts [--file <csv>]      # Step 0: import + version account base
tsx run.ts scan [options]                      # run a marketplace scan
tsx run.ts report --run <run_id>               # re-render a past run's report
```

`scan` options:

| flag | default | meaning |
|---|---|---|
| `--source` | `sample` | `sample` \| `manual` \| `apify` |
| `--marketplace` | `Rozetka` | marketplace name (provenance) |
| `--file` | — | CSV path (for `--source manual`) |
| `--query` | — | search query (for `--source apify`) |
| `--account-base` | latest | account-base version to check against |
| `--out` | `out/report-<run>.html` | report output path |
| `--fair-price` | — | reference fair price; enables the counterfeit price-flag |

### Real data without a scraper (`manual`)

Paste a marketplace search into a CSV with columns
`marketplace,url,title,price,currency,seller_name,seller_url,vat,reg_number,address,contact`
(only `url` is required) and run:

```bash
tsx run.ts scan --source manual --file data/my-search.csv --marketplace Rozetka
```

### Live scraping (`apify`)

Set `APIFY_TOKEN` in `.env`. The Rozetka actor wiring is stubbed in this POC
build (fails loudly) — Phase 1 is designed to run end-to-end without it.

---

## How classification works (the core)

Tiers run in order; the first that resolves wins. Hard identifiers first, name
last (signal strength descending):

| # | Tier | Result | Method | Cost |
|---|---|---|---|---|
| 1 | VAT exact match | authorized | `vat_exact` | free |
| 2 | Registration-number exact match | authorized | `reg_exact` | free |
| 3 | Normalized name exact (suffix/diacritic-stripped, vs legal name + aliases) | authorized | `name_exact` | free |
| 4 | Address match + 1 corroborator | authorized | `address_corroborated` | free |
| 5 | Fuzzy name near-match, no hard identifier → **LLM** (Claude Haiku, temp 0) | authorized / review | `llm` | tiny |
| 6 | No candidate within threshold | unauthorized | `no_candidate` | free |

- **The LLM fires only on the ambiguous middle** — when no hard identifier
  resolved *and* a fuzzy name candidate exists. Without `ANTHROPIC_API_KEY`,
  these cases route to `review` (the deterministic tiers still run at €0).
- **Replicable LLM:** `temperature: 0`, a pinned dated model, the full
  prompt+response logged, and verdicts **cached by input hash** — the same case
  always resolves the same way and never re-spends tokens.
- Each offer is also typed `unauthorized_genuine` (default, SDP scope) vs
  `suspected_counterfeit` (flagged on cues like an implausible price), because
  the takedown route differs for genuine vs counterfeit goods.

---

## What gets stored (traceability)

Everything lands in a single SQLite file (`enforcement.db`), so every decision
can answer *why, on what evidence, under which rules, reproducibly?*

- **`listings`** — immutable capture: raw payload + snapshot file + timestamp +
  URL. `listing_id = hash(marketplace + url)` so re-runs upsert, never duplicate.
- **`seller_identities`** — what we could extract (VAT / reg / address / contact).
- **`decisions`** — one per listing per run: verdict, type, confidence, method,
  matched account, **every signal evaluated**, plain-language reasoning,
  ruleset_version, and (if used) the full LLM model + prompt_version + prompt +
  response.
- **`runs`** — full config manifest (ruleset/prompt/account-base versions, tool
  versions, source).
- **`account_base_versions` / `accounts`** — the authorized base, versioned;
  every decision references the version it was checked against.
- **`llm_cache`** — verdict cache keyed by input hash.
- **`cases`** — one per resolved entity (or seller+marketplace), idempotent
  upsert across runs, lifecycle status.
- **`test_purchases` / `po_suspect_lists`** — Phase-3 tables (see below).

Snapshots are written to `snapshots/`. Reports to `out/`.

---

## Project layout

```
db.ts            SQLite open + schema migrations
types.ts         zod schemas + inferred types (contracts on every step)
harness.ts       typed sequential harness (Steps 1→5)
accountBase.ts   Step 0: import + version the account base (+ CSV parser)
scraper.ts       Step 1: sample | manual | apify sources + immutable capture
identity.ts      Step 2: extract the seller-identity block
matching.ts      normalization, fuzzy similarity, candidate + hard-id matchers
classify.ts      Step 3: tiered resolution + LLM escalation + verdict cache
caseStore.ts     Step 4: case lifecycle
report.ts        Step 5: manager HTML report
run.ts           CLI entry — wires the harness
data/            sample-accounts.csv, sample-listings.json (authorized-accounts.csv is gitignored)
snapshots/       saved HTML/JSON evidence captures (gitignored)
enforcement.db   SQLite audit store (gitignored, regenerated by runs)
```

---

## Configuration

Copy `.env.example` → `.env`:

```
ANTHROPIC_API_KEY=     # only for the LLM escalation tier; sample mode runs at €0 without it
APIFY_TOKEN=           # only for live Apify scraping (optional)
```

---

## Roadmap

- **Phase 1 (this repo):** ingest one marketplace, resolve identity, classify
  with reasons, store immutably, render the manager report. ✅
- **Phase 2:** per-listing **takedown packs** (snapshot + identity + timestamp +
  removal basis), routed by `type` (genuine vs counterfeit).
- **Phase 3:** **investigation / contract-case engine** — model the
  test-purchase → Japan-PO → suspect-list workflow and run the **overlap /
  leak-scoring engine** (the retailer that keeps appearing across narrowed
  low-distribution suspect lists is the leak), weighted inversely by list size.
  Schema tables (`test_purchases`, `po_suspect_lists`) are already in place.

---

## Compliance notes

- Direct scraping of marketplaces carries ToS/compliance exposure — loop in
  legal before live scraping goes to production.
- Takedown basis differs for genuine vs counterfeit goods (the exhaustion
  doctrine limits the IP route for genuine product) — hence the `type` field.
- Sole-trader VAT/address can be personal data under GDPR. The real account
  base (`data/authorized-accounts.csv`) is gitignored; store only what's needed,
  lawfully, for the enforcement purpose.

> POC for internal demonstration. Not legal advice.

/**
 * db.ts — SQLite open + schema migration.
 *
 * One file (enforcement.db) is the entire audit store: account-base versions,
 * runs, immutable listing captures, extracted identities, decisions with full
 * LLM I/O, the verdict cache, and case lifecycle. The schema mirrors §6 of the
 * build spec verbatim. Opening the DB is idempotent — the schema is created
 * with IF NOT EXISTS so every entry point can just call `openDb()`.
 */
import Database from "better-sqlite3";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = path.join(__dirname, "enforcement.db");

const SCHEMA = `
-- Authorized account base, versioned so decisions reference a snapshot.
CREATE TABLE IF NOT EXISTS account_base_versions (
  version_id   TEXT PRIMARY KEY,
  imported_at  TEXT NOT NULL,
  source_file  TEXT,
  row_count    INTEGER
);

CREATE TABLE IF NOT EXISTS accounts (
  account_id     TEXT NOT NULL,
  version_id     TEXT NOT NULL REFERENCES account_base_versions(version_id),
  legal_name     TEXT NOT NULL,
  aliases        TEXT,
  vat            TEXT,
  reg_number     TEXT,
  address        TEXT,
  country        TEXT,
  dc             TEXT,
  vas_eligible   INTEGER DEFAULT 0,
  PRIMARY KEY (account_id, version_id)
);

-- Each scan run = full provenance.
CREATE TABLE IF NOT EXISTS runs (
  run_id               TEXT PRIMARY KEY,
  started_at           TEXT NOT NULL,
  marketplace          TEXT NOT NULL,
  query                TEXT,
  source               TEXT NOT NULL,
  ruleset_version      TEXT NOT NULL,
  prompt_version       TEXT NOT NULL,
  account_base_version TEXT NOT NULL,
  tool_versions        TEXT
);

-- Immutable capture. NEVER rely on the live listing later.
CREATE TABLE IF NOT EXISTS listings (
  listing_id    TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  marketplace   TEXT NOT NULL,
  url           TEXT NOT NULL,
  title         TEXT,
  price         REAL,
  currency      TEXT,
  seller_name   TEXT,
  seller_url    TEXT,
  raw_payload   TEXT,
  snapshot_path TEXT,
  captured_at   TEXT NOT NULL
);

-- Extracted seller-identity block (what we could pull from the listing).
CREATE TABLE IF NOT EXISTS seller_identities (
  listing_id        TEXT PRIMARY KEY REFERENCES listings(listing_id),
  extracted_vat     TEXT,
  extracted_reg     TEXT,
  extracted_address TEXT,
  extracted_contact TEXT,
  extraction_notes  TEXT
);

-- One decision per listing per run. Full audit + LLM I/O.
CREATE TABLE IF NOT EXISTS decisions (
  decision_id        TEXT PRIMARY KEY,
  listing_id         TEXT NOT NULL REFERENCES listings(listing_id),
  run_id             TEXT NOT NULL REFERENCES runs(run_id),
  decision           TEXT NOT NULL,
  type               TEXT,
  confidence         REAL NOT NULL,
  method             TEXT NOT NULL,
  matched_account_id TEXT,
  signals_json       TEXT NOT NULL,
  reasoning          TEXT NOT NULL,
  ruleset_version    TEXT NOT NULL,
  model              TEXT,
  prompt_version     TEXT,
  llm_prompt         TEXT,
  llm_response       TEXT,
  decided_at         TEXT NOT NULL
);

-- Verdict cache: replicability + no repeat token spend.
CREATE TABLE IF NOT EXISTS llm_cache (
  input_hash    TEXT PRIMARY KEY,
  model         TEXT NOT NULL,
  response      TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- A case tracks a seller/entity over time across runs (dedupe + lifecycle).
CREATE TABLE IF NOT EXISTS cases (
  case_id             TEXT PRIMARY KEY,
  marketplace         TEXT,
  seller_name         TEXT,
  resolved_account_id TEXT,
  status              TEXT NOT NULL,
  first_seen          TEXT,
  last_seen           TEXT,
  action_status       TEXT,
  outcome             TEXT
);

-- ---- PHASE 3 (investigation / contract-case engine) ----
CREATE TABLE IF NOT EXISTS test_purchases (
  purchase_id     TEXT PRIMARY KEY,
  listing_id      TEXT REFERENCES listings(listing_id),
  product_article TEXT,
  factory         TEXT,
  dc              TEXT,
  vas_sticker     INTEGER DEFAULT 0,
  photos          TEXT,
  invoice_entity  TEXT,
  po_number       TEXT,
  status          TEXT,
  purchased_at    TEXT
);

CREATE TABLE IF NOT EXISTS po_suspect_lists (
  po_number       TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  PRIMARY KEY (po_number, account_id)
);

-- Helpful indexes for the report + case queries.
CREATE INDEX IF NOT EXISTS idx_listings_run        ON listings(run_id);
CREATE INDEX IF NOT EXISTS idx_decisions_run       ON decisions(run_id);
CREATE INDEX IF NOT EXISTS idx_decisions_listing   ON decisions(listing_id);
CREATE INDEX IF NOT EXISTS idx_accounts_version    ON accounts(version_id);
`;

export type DB = Database.Database;

let _db: DB | null = null;

/** Open (once) and migrate the SQLite store. Returns a shared connection. */
export function openDb(dbPath: string = DB_PATH): DB {
  if (_db) return _db;
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  _db = db;
  return db;
}

/** Close the shared connection (used by CLI on exit / tests). */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

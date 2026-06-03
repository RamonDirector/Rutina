/**
 * scraper.ts — Step 1: ingest offers from a pluggable source and capture an
 * immutable snapshot of each one.
 *
 * Sources (the rest of the pipeline neither knows nor cares which one ran):
 *   - sample : read local data/sample-listings.json   (€0, offline demo)
 *   - manual : read a pasted marketplace-search CSV    (€0, first real data)
 *   - apify  : call a Rozetka actor via Apify          (live; needs APIFY_TOKEN)
 *
 * listing_id = sha256(marketplace + '\n' + url) so re-runs UPSERT the same
 * listing instead of duplicating it. The raw payload AND a snapshot file
 * (HTML when available, otherwise a JSON snapshot) are persisted with a
 * timestamp + URL — we never rely on the live listing again.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DB } from "./db.js";
import {
  RawListingSchema,
  type Listing,
  type RawListing,
  type Source,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_DIR = path.join(__dirname, "snapshots");
const SAMPLE_PATH = path.join(__dirname, "data", "sample-listings.json");

export function listingId(marketplace: string, url: string): string {
  return crypto
    .createHash("sha256")
    .update(`${marketplace}\n${url}`)
    .digest("hex")
    .slice(0, 24);
}

// --- Source plugins ---------------------------------------------------------

export interface IngestOptions {
  source: Source;
  marketplace: string;
  filePath?: string; // for manual CSV / overriding sample path
  query?: string; // for apify
}

function loadSample(filePath: string): RawListing[] {
  const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(json)) {
    throw new Error("sample-listings.json must be a JSON array of offers");
  }
  return json.map((o) => RawListingSchema.parse(o));
}

function loadManualCsv(filePath: string, marketplace: string): RawListing[] {
  // Lazy import to avoid a cycle; accountBase owns the CSV parser.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const text = fs.readFileSync(filePath, "utf8");
  const rows = parseCsvLocal(text);
  if (rows.length < 2) return [];
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const idx = (name: string) => header.indexOf(name);

  const out: RawListing[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const get = (name: string) => {
      const i = idx(name);
      return i >= 0 ? (cells[i] ?? "").trim() : "";
    };
    const url = get("url");
    if (!url) continue;
    const priceRaw = get("price").replace(",", ".");
    const price = priceRaw ? Number(priceRaw) : null;
    out.push(
      RawListingSchema.parse({
        marketplace: get("marketplace") || marketplace,
        url,
        title: get("title") || null,
        price: Number.isFinite(price as number) ? price : null,
        currency: get("currency") || null,
        seller_name: get("seller_name") || get("seller") || null,
        seller_url: get("seller_url") || null,
        seller_info: {
          vat: get("vat") || null,
          reg_number: get("reg_number") || get("reg") || null,
          address: get("address") || null,
          contact: get("contact") || null,
        },
        snapshot_html: null,
      }),
    );
  }
  return out;
}

// Local copy of the CSV parser (kept small; mirrors accountBase.parseCsv).
function parseCsvLocal(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c === "\r") {
      /* skip */
    } else field += c;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

async function loadApify(
  marketplace: string,
  query: string | undefined,
): Promise<RawListing[]> {
  const token = process.env.APIFY_TOKEN;
  if (!token) {
    throw new Error(
      "APIFY_TOKEN is not set — cannot run live scraping. Use --source sample or --source manual for Phase 1.",
    );
  }
  // Phase-1 stub: the real Rozetka actor wiring goes here. Kept explicit so the
  // POC fails loudly instead of silently returning nothing.
  throw new Error(
    "Apify live ingest is not wired in this POC build. Run with --source sample or --source manual.",
  );
}

// --- Capture ----------------------------------------------------------------

function writeSnapshot(id: string, raw: RawListing): string {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  if (raw.snapshot_html) {
    const p = path.join(SNAPSHOT_DIR, `${id}.html`);
    fs.writeFileSync(p, raw.snapshot_html, "utf8");
    return path.relative(__dirname, p);
  }
  // No HTML from the source — persist a JSON snapshot so evidence still exists.
  const p = path.join(SNAPSHOT_DIR, `${id}.json`);
  fs.writeFileSync(p, JSON.stringify(raw, null, 2), "utf8");
  return path.relative(__dirname, p);
}

/**
 * Ingest offers from the chosen source, capture each immutably under `runId`,
 * and return the stored Listing rows. Re-running upserts by listing_id.
 */
export async function ingest(
  db: DB,
  runId: string,
  opts: IngestOptions,
): Promise<Listing[]> {
  let raws: RawListing[];
  switch (opts.source) {
    case "sample":
      raws = loadSample(opts.filePath ?? SAMPLE_PATH);
      break;
    case "manual":
      if (!opts.filePath) throw new Error("manual source requires --file <csv>");
      raws = loadManualCsv(opts.filePath, opts.marketplace);
      break;
    case "apify":
      raws = await loadApify(opts.marketplace, opts.query);
      break;
    default:
      throw new Error(`unknown source: ${opts.source as string}`);
  }

  const upsert = db.prepare(
    `INSERT INTO listings
       (listing_id, run_id, marketplace, url, title, price, currency,
        seller_name, seller_url, raw_payload, snapshot_path, captured_at)
     VALUES
       (@listing_id, @run_id, @marketplace, @url, @title, @price, @currency,
        @seller_name, @seller_url, @raw_payload, @snapshot_path, @captured_at)
     ON CONFLICT(listing_id) DO UPDATE SET
        run_id        = excluded.run_id,
        title         = excluded.title,
        price         = excluded.price,
        currency      = excluded.currency,
        seller_name   = excluded.seller_name,
        seller_url    = excluded.seller_url,
        raw_payload   = excluded.raw_payload,
        snapshot_path = excluded.snapshot_path,
        captured_at   = excluded.captured_at`,
  );

  const stored: Listing[] = [];
  const tx = db.transaction((items: RawListing[]) => {
    for (const raw of items) {
      const id = listingId(raw.marketplace, raw.url);
      const captured_at = new Date().toISOString();
      const snapshot_path = writeSnapshot(id, raw);
      const raw_payload = JSON.stringify(raw);
      upsert.run({
        listing_id: id,
        run_id: runId,
        marketplace: raw.marketplace,
        url: raw.url,
        title: raw.title,
        price: raw.price,
        currency: raw.currency,
        seller_name: raw.seller_name,
        seller_url: raw.seller_url,
        raw_payload,
        snapshot_path,
        captured_at,
      });
      stored.push({
        ...raw,
        listing_id: id,
        run_id: runId,
        raw_payload,
        snapshot_path,
        captured_at,
      });
    }
  });
  tx(raws);
  return stored;
}

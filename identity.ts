/**
 * identity.ts — Step 2: extract the seller-identity block from a captured
 * listing and persist it.
 *
 * What we can pull depends heavily on the marketplace (availability asymmetry):
 *   - EU marketplaces (eMAG, Empik) usually surface trader name/address, often
 *     VAT — so hard identifiers are frequently present.
 *   - Rozetka (UA), Temu / AliExpress (CN) usually do NOT expose VAT/address —
 *     identity often can't be resolved from the listing alone and the case will
 *     route to `review` / a Phase-3 test purchase.
 *
 * This POC reads identifiers from the source's structured `seller_info` block
 * (the realistic shape) and falls back to lightweight regex over the raw
 * payload to catch VAT/reg numbers embedded in free text. It records an
 * `extraction_notes` line explaining what was and wasn't available.
 */
import type { DB } from "./db.js";
import {
  RawListingSchema,
  SellerIdentitySchema,
  type Listing,
  type SellerIdentity,
} from "./types.js";

// VAT patterns for the countries in scope. Deliberately permissive — exact
// validation happens at match time via normalizeVat.
const VAT_RX =
  /\b((?:PL|DE|FR|RO|UA|GB|IT|ES|NL|BE|AT|UK)\s?[-]?\s?\d[\d\s-]{6,14}\d)\b/i;
// Generic registration-number cues (NIP/REGON/KRS/CUI/EDRPOU) near a label.
const REG_RX =
  /\b(?:NIP|REGON|KRS|CUI|EDRPOU|ЄДРПОУ|reg(?:\.|istration)?(?:\s*no\.?)?)\b[:\s#]*([A-Z0-9][A-Z0-9\s-]{4,16}[A-Z0-9])/i;

function firstMatch(rx: RegExp, text: string): string | null {
  const m = rx.exec(text);
  return m ? (m[1] ?? m[0]).trim() : null;
}

/** Pure extraction from a captured listing (no DB). */
export function extractIdentity(listing: Listing): SellerIdentity {
  const raw = RawListingSchema.parse(JSON.parse(listing.raw_payload));
  const info = raw.seller_info ?? {};

  // Prefer the structured block; fall back to scanning the raw payload text.
  const rawText = listing.raw_payload;
  const vat = info.vat ?? firstMatch(VAT_RX, rawText);
  const reg = info.reg_number ?? firstMatch(REG_RX, rawText);
  const address = info.address ?? null;
  const contact = info.contact ?? null;

  const found: string[] = [];
  const missing: string[] = [];
  (
    [
      ["VAT", vat],
      ["reg_number", reg],
      ["address", address],
      ["contact", contact],
    ] as const
  ).forEach(([label, val]) => (val ? found.push(label) : missing.push(label)));

  let notes = `found: ${found.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}.`;
  if (!vat && !reg && !address) {
    notes +=
      " No hard identifier exposed on this listing (typical for UA/CN marketplaces) — likely routes to review / test purchase.";
  }

  return SellerIdentitySchema.parse({
    listing_id: listing.listing_id,
    extracted_vat: vat || null,
    extracted_reg: reg || null,
    extracted_address: address || null,
    extracted_contact: contact || null,
    extraction_notes: notes,
  });
}

/** Extract + persist the identity block for a listing. */
export function extractAndStore(db: DB, listing: Listing): SellerIdentity {
  const identity = extractIdentity(listing);
  db.prepare(
    `INSERT OR REPLACE INTO seller_identities
       (listing_id, extracted_vat, extracted_reg, extracted_address, extracted_contact, extraction_notes)
     VALUES (@listing_id, @extracted_vat, @extracted_reg, @extracted_address, @extracted_contact, @extraction_notes)`,
  ).run(identity);
  return identity;
}

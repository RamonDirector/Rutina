/**
 * caseStore.ts — Step 4: assemble / update a case per resolved entity.
 *
 * A case tracks one seller/entity over time across runs (dedupe + lifecycle).
 * It is keyed for idempotent upsert (traceability gate: re-runs update, never
 * duplicate):
 *   - if the decision resolved an account → key by "acct:<account_id>"
 *   - otherwise                           → key by "mkt:<marketplace>:<seller>"
 *
 * Status advances along: detected → identity_resolved → test_purchased →
 * traced_to_source → actioned → outcome. Phase 1 only sets the first two.
 */
import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { Decision, Listing } from "./types.js";

export type CaseStatus =
  | "detected"
  | "identity_resolved"
  | "test_purchased"
  | "traced_to_source"
  | "actioned"
  | "outcome";

export function caseKey(listing: Listing, decision: Decision): string {
  if (decision.matched_account_id) {
    return `acct:${decision.matched_account_id}`;
  }
  const seller = (listing.seller_name ?? "unknown").trim().toLowerCase();
  const raw = `mkt:${listing.marketplace}:${seller}`;
  // Hash the free-form tail so keys stay short + filesystem/url safe.
  return `mkt:${listing.marketplace}:${crypto
    .createHash("sha256")
    .update(raw)
    .digest("hex")
    .slice(0, 16)}`;
}

/** Create or update the case for a (listing, decision) pair. Returns case_id. */
export function upsertCase(
  db: DB,
  listing: Listing,
  decision: Decision,
): string {
  const case_id = caseKey(listing, decision);
  const now = new Date().toISOString();
  const status: CaseStatus = decision.matched_account_id
    ? "identity_resolved"
    : "detected";

  const existing = db
    .prepare(`SELECT case_id, first_seen, status FROM cases WHERE case_id = ?`)
    .get(case_id) as { case_id: string; first_seen: string; status: string } | undefined;

  if (existing) {
    // Don't regress status; only advance it.
    const advanced = rankStatus(status) > rankStatus(existing.status as CaseStatus)
      ? status
      : (existing.status as CaseStatus);
    db.prepare(
      `UPDATE cases SET last_seen = ?, status = ?, seller_name = ?, resolved_account_id = ? WHERE case_id = ?`,
    ).run(now, advanced, listing.seller_name ?? null, decision.matched_account_id, case_id);
  } else {
    db.prepare(
      `INSERT INTO cases
         (case_id, marketplace, seller_name, resolved_account_id, status, first_seen, last_seen, action_status, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      case_id,
      listing.marketplace,
      listing.seller_name ?? null,
      decision.matched_account_id,
      status,
      now,
      now,
      null,
      null,
    );
  }
  return case_id;
}

function rankStatus(s: CaseStatus): number {
  const order: CaseStatus[] = [
    "detected",
    "identity_resolved",
    "test_purchased",
    "traced_to_source",
    "actioned",
    "outcome",
  ];
  const i = order.indexOf(s);
  return i < 0 ? 0 : i;
}

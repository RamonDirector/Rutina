/**
 * types.ts — Runtime contracts (zod) + inferred TypeScript types for every
 * pipeline boundary. Each harness step validates its input and output against
 * these schemas, so a malformed record halts the chain instead of silently
 * corrupting the audit store.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Account base (Step 0)
// ---------------------------------------------------------------------------

export const AccountSchema = z.object({
  account_id: z.string().min(1),
  legal_name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  vat: z.string().nullable().default(null),
  reg_number: z.string().nullable().default(null),
  address: z.string().nullable().default(null),
  country: z.string().nullable().default(null),
  dc: z.string().nullable().default(null), // distribution center serving them
  vas_eligible: z.boolean().default(false), // value-added-services eligible
});
export type Account = z.infer<typeof AccountSchema>;

// ---------------------------------------------------------------------------
// Listings (Step 1 — immutable capture)
// ---------------------------------------------------------------------------

export const SourceSchema = z.enum(["sample", "manual", "apify"]);
export type Source = z.infer<typeof SourceSchema>;

/** Shape a source plugin must emit for each offer before we capture it. */
export const RawListingSchema = z.object({
  marketplace: z.string().min(1),
  url: z.string().url(),
  title: z.string().nullable().default(null),
  price: z.number().nullable().default(null),
  currency: z.string().nullable().default(null),
  seller_name: z.string().nullable().default(null),
  seller_url: z.string().nullable().default(null),
  // Free-form structured seller block lifted from the listing, if present.
  seller_info: z
    .object({
      vat: z.string().nullable().optional(),
      reg_number: z.string().nullable().optional(),
      address: z.string().nullable().optional(),
      contact: z.string().nullable().optional(),
    })
    .partial()
    .nullable()
    .default(null),
  // Raw HTML to persist as the evidence snapshot, if the source provides it.
  snapshot_html: z.string().nullable().default(null),
});
export type RawListing = z.infer<typeof RawListingSchema>;

/** A captured listing as stored (with a stable id + snapshot path). */
export const ListingSchema = RawListingSchema.extend({
  listing_id: z.string().min(1),
  run_id: z.string().min(1),
  raw_payload: z.string(),
  snapshot_path: z.string().nullable().default(null),
  captured_at: z.string().min(1),
});
export type Listing = z.infer<typeof ListingSchema>;

// ---------------------------------------------------------------------------
// Extracted seller identity (Step 2)
// ---------------------------------------------------------------------------

export const SellerIdentitySchema = z.object({
  listing_id: z.string().min(1),
  extracted_vat: z.string().nullable().default(null),
  extracted_reg: z.string().nullable().default(null),
  extracted_address: z.string().nullable().default(null),
  extracted_contact: z.string().nullable().default(null),
  extraction_notes: z.string().nullable().default(null),
});
export type SellerIdentity = z.infer<typeof SellerIdentitySchema>;

// ---------------------------------------------------------------------------
// Decisions (Step 3 — the core)
// ---------------------------------------------------------------------------

export const DecisionVerdictSchema = z.enum([
  "authorized",
  "unauthorized",
  "review",
]);
export type DecisionVerdict = z.infer<typeof DecisionVerdictSchema>;

export const DecisionTypeSchema = z.enum([
  "suspected_counterfeit",
  "unauthorized_genuine",
  "unknown",
]);
export type DecisionType = z.infer<typeof DecisionTypeSchema>;

export const MethodSchema = z.enum([
  "vat_exact",
  "reg_exact",
  "name_exact",
  "address_corroborated",
  "llm",
  "no_candidate",
]);
export type Method = z.infer<typeof MethodSchema>;

/** One signal that was evaluated during resolution (logged in full). */
export const SignalSchema = z.object({
  signal: z.string(), // e.g. 'vat_exact', 'name_similarity'
  evaluated: z.boolean(),
  result: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  detail: z.string().optional(),
});
export type Signal = z.infer<typeof SignalSchema>;

export const DecisionSchema = z.object({
  decision_id: z.string().min(1),
  listing_id: z.string().min(1),
  run_id: z.string().min(1),
  decision: DecisionVerdictSchema,
  type: DecisionTypeSchema,
  confidence: z.number().min(0).max(1),
  method: MethodSchema,
  matched_account_id: z.string().nullable().default(null),
  signals: z.array(SignalSchema),
  reasoning: z.string().min(1),
  ruleset_version: z.string().min(1),
  // LLM provenance (null unless the LLM tier fired):
  model: z.string().nullable().default(null),
  prompt_version: z.string().nullable().default(null),
  llm_prompt: z.string().nullable().default(null),
  llm_response: z.string().nullable().default(null),
  decided_at: z.string().min(1),
});
export type Decision = z.infer<typeof DecisionSchema>;

// ---------------------------------------------------------------------------
// LLM verdict contract (structured JSON we force the model to return)
// ---------------------------------------------------------------------------

export const LlmVerdictSchema = z.object({
  same_entity: z.enum(["yes", "no", "uncertain"]),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
  matched_account_id: z.string().nullable().optional(),
});
export type LlmVerdict = z.infer<typeof LlmVerdictSchema>;

// ---------------------------------------------------------------------------
// Run manifest (provenance)
// ---------------------------------------------------------------------------

export const RunSchema = z.object({
  run_id: z.string().min(1),
  started_at: z.string().min(1),
  marketplace: z.string().min(1),
  query: z.string().nullable().default(null),
  source: SourceSchema,
  ruleset_version: z.string().min(1),
  prompt_version: z.string().min(1),
  account_base_version: z.string().min(1),
  tool_versions: z.record(z.string()).default({}),
});
export type Run = z.infer<typeof RunSchema>;

/**
 * classify.ts — Step 3: resolve seller identity & classify the offer.
 *
 * Tiers run in order; the first that resolves wins (design principle #1 —
 * hard identifiers first, name last):
 *   1. VAT exact match            → authorized   (method: vat_exact,   conf 1.0)  [free]
 *   2. Reg-number exact match     → authorized   (method: reg_exact,   conf 0.99) [free]
 *   3. Normalized name exact      → authorized   (method: name_exact,  conf 0.92) [free]
 *   4. Address + 1 corroborator   → authorized   (method: address_corroborated)   [free]
 *   5. Fuzzy near-match, no hard  → LLM (Haiku, temp 0) → authorized | review     [tiny cost]
 *      id present
 *   6. No candidate in threshold  → unauthorized  (method: no_candidate, conf 0.9) [free]
 *
 * Principle #2: the LLM is called ONLY on the ambiguous middle — when no hard
 * identifier resolved AND a fuzzy name candidate exists. Verdicts are cached by
 * input hash (replicability + no repeat spend), the call runs at temperature 0
 * against a pinned model, and the full prompt + response are logged.
 */
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { DB } from "./db.js";
import {
  DecisionSchema,
  LlmVerdictSchema,
  type Account,
  type Decision,
  type Listing,
  type SellerIdentity,
  type Signal,
} from "./types.js";
import {
  findCandidates,
  matchAddressCorroborated,
  matchNameExact,
  matchReg,
  matchVat,
  normalizeName,
  similarity,
} from "./matching.js";

// Versioning — bump these when the logic / prompt changes (traceability).
export const RULESET_VERSION = "1.0.0";
export const PROMPT_VERSION = "2026-06-03.1";
// Pinned model (dated) so the same case always resolves the same way.
export const MODEL = "claude-haiku-4-5-20251001";

// Rough Haiku 4.5 pricing for the run-cost figure (USD per million tokens),
// converted to EUR. Estimates only — labelled as such in the report.
const USD_PER_MTOK_IN = 1.0;
const USD_PER_MTOK_OUT = 5.0;
const USD_TO_EUR = 0.92;

// Fuzzy candidate gate: below this, we don't even consider the LLM. Set
// conservatively — name similarity is the weakest, most gameable signal, so a
// weak partial-token overlap (e.g. "...Shoes UA" vs "...Shoes UK") should fall
// through to no_candidate rather than spend a token on a likely false match.
const FUZZY_MIN = 0.6;
// Implausible-price heuristic for the counterfeit flag (fraction of a sane
// floor price). Tunable; conservative by default.
const COUNTERFEIT_PRICE_FRACTION = 0.4;

export interface ClassifyContext {
  db: DB;
  runId: string;
  accounts: Account[];
  /** Reference "fair" price per marketplace/title bucket, if known (POC: optional). */
  fairPriceHint?: number | null;
}

export interface ClassifyResult {
  decision: Decision;
  costEur: number; // incremental LLM cost for this decision
}

function newDecisionId(listingId: string, runId: string): string {
  return crypto
    .createHash("sha256")
    .update(`${listingId}\n${runId}`)
    .digest("hex")
    .slice(0, 24);
}

/** Default type: unauthorized-genuine for SDP scope; flag counterfeit on cues. */
function inferType(
  verdict: "authorized" | "unauthorized" | "review",
  listing: Listing,
  ctx: ClassifyContext,
): { type: "suspected_counterfeit" | "unauthorized_genuine" | "unknown"; flag?: string } {
  if (verdict === "authorized") return { type: "unauthorized_genuine" }; // n/a but typed
  const fair = ctx.fairPriceHint ?? null;
  if (
    verdict === "unauthorized" &&
    fair &&
    listing.price != null &&
    listing.price < fair * COUNTERFEIT_PRICE_FRACTION
  ) {
    return {
      type: "suspected_counterfeit",
      flag: `price ${listing.price} is < ${(COUNTERFEIT_PRICE_FRACTION * 100).toFixed(0)}% of fair ${fair}`,
    };
  }
  if (verdict === "review") return { type: "unknown" };
  return { type: "unauthorized_genuine" };
}

// --- LLM escalation (cached) ------------------------------------------------

function llmInputHash(prompt: string): string {
  return crypto
    .createHash("sha256")
    .update(`${MODEL}\n${PROMPT_VERSION}\n${prompt}`)
    .digest("hex");
}

function buildLlmPrompt(
  seller: { name: string | null; identity: SellerIdentity },
  candidates: Account[],
): string {
  const cand = candidates
    .map(
      (c, i) =>
        `  ${i + 1}. account_id=${c.account_id} | legal_name="${c.legal_name}"` +
        (c.aliases.length ? ` | aliases=${JSON.stringify(c.aliases)}` : "") +
        (c.vat ? ` | vat=${c.vat}` : "") +
        (c.country ? ` | country=${c.country}` : "") +
        (c.address ? ` | address="${c.address}"` : ""),
    )
    .join("\n");

  return [
    "You are an entity-resolution assistant for a brand's selective-distribution enforcement.",
    "Decide whether the marketplace SELLER is the SAME LEGAL ENTITY as one of the authorized ACCOUNT CANDIDATES.",
    "Storefront names are weak and often deliberately disguised — weigh any hard identifiers (VAT, registration number, address) far above name similarity.",
    "If there is no strong evidence they are the same legal entity, answer 'no' or 'uncertain'. Do not guess.",
    "",
    "SELLER:",
    `  storefront_name: ${seller.name ?? "(none)"}`,
    `  vat: ${seller.identity.extracted_vat ?? "(none)"}`,
    `  reg_number: ${seller.identity.extracted_reg ?? "(none)"}`,
    `  address: ${seller.identity.extracted_address ?? "(none)"}`,
    `  contact: ${seller.identity.extracted_contact ?? "(none)"}`,
    "",
    "AUTHORIZED ACCOUNT CANDIDATES:",
    cand || "  (none)",
    "",
    'Respond with ONLY a JSON object, no prose, matching exactly:',
    '{"same_entity":"yes|no|uncertain","confidence":0.0,"reasoning":"...","matched_account_id":"<id or null>"}',
  ].join("\n");
}

interface LlmCallResult {
  raw: string;
  inputTokens: number;
  outputTokens: number;
  cached: boolean;
}

async function callLlmCached(
  db: DB,
  prompt: string,
): Promise<LlmCallResult> {
  const hash = llmInputHash(prompt);
  const cachedRow = db
    .prepare(`SELECT response FROM llm_cache WHERE input_hash = ?`)
    .get(hash) as { response: string } | undefined;
  if (cachedRow) {
    return { raw: cachedRow.response, inputTokens: 0, outputTokens: 0, cached: true };
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    // No key → cannot escalate. Caller treats this as 'uncertain' → review.
    return { raw: "", inputTokens: 0, outputTokens: 0, cached: false };
  }

  const client = new Anthropic({ apiKey });
  const resp = await client.messages.create({
    model: MODEL,
    max_tokens: 512,
    temperature: 0,
    messages: [{ role: "user", content: prompt }],
  });
  const text = resp.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();

  db.prepare(
    `INSERT OR REPLACE INTO llm_cache (input_hash, model, response, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(hash, MODEL, text, new Date().toISOString());

  return {
    raw: text,
    inputTokens: resp.usage?.input_tokens ?? 0,
    outputTokens: resp.usage?.output_tokens ?? 0,
    cached: false,
  };
}

function estimateCostEur(inputTokens: number, outputTokens: number): number {
  const usd =
    (inputTokens / 1_000_000) * USD_PER_MTOK_IN +
    (outputTokens / 1_000_000) * USD_PER_MTOK_OUT;
  return usd * USD_TO_EUR;
}

// --- The classifier ---------------------------------------------------------

export async function classify(
  ctx: ClassifyContext,
  listing: Listing,
  identity: SellerIdentity,
): Promise<ClassifyResult> {
  const { accounts } = ctx;
  const signals: Signal[] = [];
  const decided_at = new Date().toISOString();
  const decision_id = newDecisionId(listing.listing_id, ctx.runId);

  const base = {
    decision_id,
    listing_id: listing.listing_id,
    run_id: ctx.runId,
    ruleset_version: RULESET_VERSION,
    decided_at,
    model: null as string | null,
    prompt_version: null as string | null,
    llm_prompt: null as string | null,
    llm_response: null as string | null,
  };

  const finalize = (
    partial: Pick<
      Decision,
      "decision" | "confidence" | "method" | "matched_account_id" | "reasoning"
    > & Partial<Pick<Decision, "model" | "prompt_version" | "llm_prompt" | "llm_response">>,
    costEur = 0,
  ): ClassifyResult => {
    const { type, flag } = inferType(partial.decision, listing, ctx);
    if (flag) signals.push({ signal: "counterfeit_price_flag", evaluated: true, result: true, detail: flag });
    const decision = DecisionSchema.parse({
      ...base,
      ...partial,
      type,
      signals,
    });
    return { decision, costEur };
  };

  // Tier 1 — VAT exact.
  const vatHit = matchVat(identity.extracted_vat, accounts);
  signals.push({
    signal: "vat_exact",
    evaluated: !!identity.extracted_vat,
    result: vatHit ? vatHit.account_id : false,
    detail: identity.extracted_vat ? `seller VAT=${identity.extracted_vat}` : "no VAT on listing",
  });
  if (vatHit) {
    return finalize({
      decision: "authorized",
      confidence: 1.0,
      method: "vat_exact",
      matched_account_id: vatHit.account_id,
      reasoning: `VAT ${identity.extracted_vat} exactly matches authorized account ${vatHit.account_id} (${vatHit.legal_name}). Definitive regardless of storefront name.`,
    });
  }

  // Tier 2 — Reg number exact.
  const regHit = matchReg(identity.extracted_reg, accounts);
  signals.push({
    signal: "reg_exact",
    evaluated: !!identity.extracted_reg,
    result: regHit ? regHit.account_id : false,
    detail: identity.extracted_reg ? `seller reg=${identity.extracted_reg}` : "no reg number on listing",
  });
  if (regHit) {
    return finalize({
      decision: "authorized",
      confidence: 0.99,
      method: "reg_exact",
      matched_account_id: regHit.account_id,
      reasoning: `Registration number ${identity.extracted_reg} exactly matches authorized account ${regHit.account_id} (${regHit.legal_name}).`,
    });
  }

  // Tier 3 — Normalized name exact.
  const nameHit = matchNameExact(listing.seller_name, accounts);
  signals.push({
    signal: "name_exact",
    evaluated: !!listing.seller_name,
    result: nameHit ? nameHit.account_id : false,
    detail: listing.seller_name ? `normalized="${normalizeName(listing.seller_name)}"` : "no seller name",
  });
  if (nameHit) {
    return finalize({
      decision: "authorized",
      confidence: 0.92,
      method: "name_exact",
      matched_account_id: nameHit.account_id,
      reasoning: `Storefront name normalizes exactly to authorized account ${nameHit.account_id} (${nameHit.legal_name}). Name-only — weaker than a hard identifier but exact.`,
    });
  }

  // Tier 4 — Address + corroborator.
  const addrHit = matchAddressCorroborated(identity, listing.seller_name, accounts);
  signals.push({
    signal: "address_corroborated",
    evaluated: !!identity.extracted_address,
    result: addrHit ? addrHit.account.account_id : false,
    detail: addrHit ? `corroborator: ${addrHit.corroborator}` : "no corroborated address match",
  });
  if (addrHit) {
    return finalize({
      decision: "authorized",
      confidence: 0.85,
      method: "address_corroborated",
      matched_account_id: addrHit.account.account_id,
      reasoning: `Registered address matches authorized account ${addrHit.account.account_id} (${addrHit.account.legal_name}) with corroborator ${addrHit.corroborator}.`,
    });
  }

  // Tier 5 — Fuzzy candidates → LLM escalation (only if a candidate exists).
  const candidates = findCandidates({ seller_name: listing.seller_name }, accounts, FUZZY_MIN);
  const topScore = candidates[0]?.score ?? 0;
  signals.push({
    signal: "fuzzy_name_candidates",
    evaluated: true,
    result: candidates.length,
    detail: candidates.length
      ? `top=${candidates[0]!.account.account_id} score=${topScore.toFixed(2)}`
      : "no candidate above fuzzy threshold",
  });

  if (candidates.length > 0) {
    const prompt = buildLlmPrompt(
      { name: listing.seller_name, identity },
      candidates.map((c) => c.account),
    );
    const llm = await callLlmCached(ctx.db, prompt);
    const costEur = estimateCostEur(llm.inputTokens, llm.outputTokens);

    if (!llm.raw) {
      // No API key (or empty response) → cannot resolve the ambiguous case.
      signals.push({
        signal: "llm",
        evaluated: false,
        result: null,
        detail: "LLM unavailable (no ANTHROPIC_API_KEY) — routed to review",
      });
      return finalize(
        {
          decision: "review",
          confidence: 0.4,
          method: "llm",
          matched_account_id: null,
          reasoning: `Fuzzy name match to ${candidates[0]!.account.legal_name} (score ${topScore.toFixed(2)}) but no hard identifier and the LLM escalation tier is unavailable (no API key). Manual review required.`,
          model: MODEL,
          prompt_version: PROMPT_VERSION,
          llm_prompt: prompt,
          llm_response: null,
        },
        costEur,
      );
    }

    // Parse the structured verdict.
    let parsed: ReturnType<typeof LlmVerdictSchema.safeParse>;
    try {
      const json = JSON.parse(extractJson(llm.raw));
      parsed = LlmVerdictSchema.safeParse(json);
    } catch {
      parsed = LlmVerdictSchema.safeParse(null);
    }

    if (parsed.success && parsed.data.same_entity === "yes") {
      const matched =
        parsed.data.matched_account_id ?? candidates[0]!.account.account_id;
      signals.push({ signal: "llm", evaluated: true, result: "yes", detail: parsed.data.reasoning });
      return finalize(
        {
          decision: "authorized",
          confidence: Math.min(0.9, Math.max(0.6, parsed.data.confidence)),
          method: "llm",
          matched_account_id: matched,
          reasoning: `LLM resolved seller as the same legal entity as ${matched}: ${parsed.data.reasoning}`,
          model: MODEL,
          prompt_version: PROMPT_VERSION,
          llm_prompt: prompt,
          llm_response: llm.raw,
        },
        costEur,
      );
    }

    // 'no' or 'uncertain' → review (we don't auto-mark unauthorized off a
    // fuzzy name, to avoid false positives against a near-name twin).
    const verdict = parsed.success ? parsed.data.same_entity : "unparseable";
    const why = parsed.success ? parsed.data.reasoning : "LLM response could not be parsed as the required JSON";
    signals.push({ signal: "llm", evaluated: true, result: verdict, detail: why });
    return finalize(
      {
        decision: "review",
        confidence: 0.5,
        method: "llm",
        matched_account_id: null,
        reasoning: `Fuzzy name candidate ${candidates[0]!.account.legal_name} (score ${topScore.toFixed(2)}); LLM verdict "${verdict}": ${why}. Routed to review rather than auto-flagged to avoid a near-name false positive.`,
        model: MODEL,
        prompt_version: PROMPT_VERSION,
        llm_prompt: prompt,
        llm_response: llm.raw,
      },
      costEur,
    );
  }

  // Tier 6 — No candidate within threshold → unauthorized.
  const bestAny = accounts.reduce(
    (m, a) => Math.max(m, similarity(listing.seller_name, a.legal_name)),
    0,
  );
  return finalize({
    decision: "unauthorized",
    confidence: 0.9,
    method: "no_candidate",
    matched_account_id: null,
    reasoning: `Seller "${listing.seller_name ?? "(unknown)"}" matches no authorized account on any tier (no VAT/reg/address match; best name similarity ${bestAny.toFixed(2)} < ${FUZZY_MIN}). Classified unauthorized under the selective-distribution policy.`,
  });
}

/** Pull the first JSON object out of a possibly chatty LLM response. */
function extractJson(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text;
}

/** Persist a decision row (full audit + LLM I/O). */
export function storeDecision(db: DB, d: Decision): void {
  db.prepare(
    `INSERT OR REPLACE INTO decisions
       (decision_id, listing_id, run_id, decision, type, confidence, method,
        matched_account_id, signals_json, reasoning, ruleset_version,
        model, prompt_version, llm_prompt, llm_response, decided_at)
     VALUES
       (@decision_id, @listing_id, @run_id, @decision, @type, @confidence, @method,
        @matched_account_id, @signals_json, @reasoning, @ruleset_version,
        @model, @prompt_version, @llm_prompt, @llm_response, @decided_at)`,
  ).run({
    decision_id: d.decision_id,
    listing_id: d.listing_id,
    run_id: d.run_id,
    decision: d.decision,
    type: d.type,
    confidence: d.confidence,
    method: d.method,
    matched_account_id: d.matched_account_id,
    signals_json: JSON.stringify(d.signals),
    reasoning: d.reasoning,
    ruleset_version: d.ruleset_version,
    model: d.model,
    prompt_version: d.prompt_version,
    llm_prompt: d.llm_prompt,
    llm_response: d.llm_response,
    decided_at: d.decided_at,
  });
}

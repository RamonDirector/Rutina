/**
 * matching.ts — Normalization + fuzzy similarity + candidate finding.
 *
 * Design principle #1: hard identifiers first, name last. This module supplies
 * the deterministic primitives the classifier leans on:
 *   - normalizeVat / normalizeReg : strip formatting so exact-match is reliable.
 *   - normalizeName               : strip legal suffixes + diacritics + noise.
 *   - similarity                  : token-aware fuzzy score (0..1) for the
 *                                   weakest, gameable signal — used only to
 *                                   surface candidates for the LLM tier.
 *   - findCandidates              : rank account-base rows for a seller block.
 *
 * No I/O here — pure functions, trivially testable and fully deterministic
 * (replicability requirement).
 */
import type { Account, SellerIdentity } from "./types.js";

// Legal-form suffixes across the marketplaces in scope (PL/RO/UA/EU/UK/US).
// Stripped before name comparison so "Foo Sp. z o.o." == "FOO LLC" on the stem.
const LEGAL_SUFFIXES = [
  "sp z o o",
  "sp zoo",
  "spzoo",
  "s a",
  "sa",
  "sp j",
  "sp k",
  "sp komandytowa",
  "spolka",
  "gmbh",
  "ag",
  "ug",
  "kg",
  "ohg",
  "ltd",
  "limited",
  "plc",
  "llc",
  "llp",
  "inc",
  "incorporated",
  "corp",
  "co",
  "company",
  "srl",
  "s r l",
  "sl",
  "s l",
  "bv",
  "b v",
  "nv",
  "n v",
  "oy",
  "ab",
  "as",
  "sas",
  "sarl",
  "tov", // ТОВ — Ukrainian LLC, transliterated
  "ooo", // ООО — Russian/UA LLC
  "pp", // приватне підприємство
  "fop", // ФОП — Ukrainian sole trader
  "pat",
  "zat",
];

/** Lowercase, transliterate the common Cyrillic letters, drop diacritics. */
function deburr(input: string): string {
  // Normalize Unicode then strip combining marks (handles ł, ż, ó, ç, ș, etc.
  // for Latin; ł needs an explicit pass because it has no decomposition).
  let s = input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/gi, "l")
    .replace(/đ/gi, "d")
    .replace(/ø/gi, "o");

  // Lightweight Cyrillic→Latin so "АСІКС" can meet "ASICS" at the fuzzy tier.
  const CYR: Record<string, string> = {
    а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", є: "ie",
    ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i", к: "k", л: "l",
    м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u",
    ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ь: "",
    ю: "iu", я: "ia", ы: "y", э: "e", ё: "e", ъ: "",
  };
  s = s.toLowerCase().replace(/[Ѐ-ӿ]/g, (ch) => CYR[ch] ?? ch);
  return s;
}

/** Normalize a company name: deburr, drop punctuation + legal suffixes. */
export function normalizeName(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = deburr(raw)
    .replace(/[^a-z0-9\s]/g, " ") // punctuation → space
    .replace(/\s+/g, " ")
    .trim();

  // Strip legal suffixes wherever they appear as whole tokens.
  const suffixSet = new Set(LEGAL_SUFFIXES);
  const tokens = s.split(" ").filter((t) => t && !suffixSet.has(t));
  return tokens.join(" ").trim();
}

/** Normalize a VAT number: uppercase, strip everything but [A-Z0-9]. */
export function normalizeVat(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Normalize a registration number (NIP/REGON/KRS/CUI/EDRPOU): digits/alnum. */
export function normalizeReg(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// --- Fuzzy similarity ------------------------------------------------------

/** Levenshtein edit distance (iterative, O(n·m) space-optimized). */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1]! + 1,
        prev[j]! + 1,
        prev[j - 1]! + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length]!;
}

function charRatio(a: string, b: string): number {
  if (!a && !b) return 1;
  const dist = levenshtein(a, b);
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - dist / max;
}

/** Jaccard overlap of token sets — robust to word reordering. */
function tokenJaccard(a: string, b: string): number {
  const sa = new Set(a.split(" ").filter(Boolean));
  const sb = new Set(b.split(" ").filter(Boolean));
  if (!sa.size && !sb.size) return 1;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Name similarity in [0,1]. Blends character-level edit ratio with token-set
 * overlap so both "asics polska" vs "asics poland" and reordered tokens score
 * sensibly. Inputs are normalized first.
 */
export function similarity(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  return Math.max(charRatio(na, nb), tokenJaccard(na, nb));
}

// --- Candidate finding ------------------------------------------------------

export interface Candidate {
  account: Account;
  score: number; // best name similarity vs legal_name + aliases
  matchedOn: string; // which name produced the best score
}

/**
 * Rank account-base rows by name similarity to the seller, returning those at
 * or above `minScore`. This only *surfaces* candidates for the LLM tier — it
 * never decides authorization. Hard identifiers are matched directly in the
 * classifier, not here.
 */
export function findCandidates(
  seller: { seller_name?: string | null },
  accounts: Account[],
  minScore = 0.55,
  limit = 5,
): Candidate[] {
  const name = seller.seller_name ?? "";
  const scored: Candidate[] = [];
  for (const acc of accounts) {
    const names = [acc.legal_name, ...acc.aliases];
    let best = 0;
    let bestName = acc.legal_name;
    for (const n of names) {
      const s = similarity(name, n);
      if (s > best) {
        best = s;
        bestName = n;
      }
    }
    if (best >= minScore) {
      scored.push({ account: acc, score: best, matchedOn: bestName });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** Find the single account with an exact normalized VAT match, if any. */
export function matchVat(
  vat: string | null | undefined,
  accounts: Account[],
): Account | null {
  const target = normalizeVat(vat);
  if (!target) return null;
  return accounts.find((a) => a.vat && normalizeVat(a.vat) === target) ?? null;
}

/** Find the single account with an exact normalized reg-number match, if any. */
export function matchReg(
  reg: string | null | undefined,
  accounts: Account[],
): Account | null {
  const target = normalizeReg(reg);
  if (!target) return null;
  return (
    accounts.find((a) => a.reg_number && normalizeReg(a.reg_number) === target) ??
    null
  );
}

/** Find an exact normalized-name match against legal_name or any alias. */
export function matchNameExact(
  name: string | null | undefined,
  accounts: Account[],
): Account | null {
  const target = normalizeName(name);
  if (!target) return null;
  for (const acc of accounts) {
    if (normalizeName(acc.legal_name) === target) return acc;
    if (acc.aliases.some((al) => normalizeName(al) === target)) return acc;
  }
  return null;
}

/**
 * Address corroboration: normalized address equality (street number + name
 * tokens) AND at least one corroborating signal (matching country, or a
 * non-empty contact/name token overlap). Address alone is *not* unique.
 */
export function matchAddressCorroborated(
  identity: Pick<SellerIdentity, "extracted_address">,
  sellerName: string | null | undefined,
  accounts: Account[],
): { account: Account; corroborator: string } | null {
  const addr = normalizeAddress(identity.extracted_address);
  if (!addr) return null;
  for (const acc of accounts) {
    if (!acc.address) continue;
    if (normalizeAddress(acc.address) !== addr) continue;
    // Require a corroborator so a shared serviced-office address can't carry
    // the decision on its own.
    const nameSim = similarity(sellerName, acc.legal_name);
    if (nameSim >= 0.45) {
      return { account: acc, corroborator: `name_similarity=${nameSim.toFixed(2)}` };
    }
  }
  return null;
}

/** Normalize an address for equality: deburr, strip punctuation, sort-ish. */
export function normalizeAddress(raw: string | null | undefined): string {
  if (!raw) return "";
  return deburr(raw)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

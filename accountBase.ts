/**
 * accountBase.ts — Step 0: load & version the authorized account base.
 *
 * Reads a CSV export (legal name, aliases, VAT, reg number, address, country,
 * and optionally DC-served + VAS-eligible), writes a new immutable version row
 * plus the account rows under that version. Every later decision references the
 * version_id it was checked against (traceability gate).
 *
 * A tiny dependency-free CSV reader is used so the POC has no extra install.
 */
import fs from "node:fs";
import type { DB } from "./db.js";
import { AccountSchema, type Account } from "./types.js";

/** Minimal RFC-4180-ish CSV parser: handles quotes, escaped quotes, newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  // Strip a UTF-8 BOM if present.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c === "\r") {
      // ignore; \n handles the row break
    } else {
      field += c;
    }
  }
  // Flush trailing field/row if the file didn't end in a newline.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

// Map flexible header names → our canonical fields.
const HEADER_ALIASES: Record<string, keyof Account> = {
  account_id: "account_id",
  id: "account_id",
  "account id": "account_id",
  legal_name: "legal_name",
  "legal name": "legal_name",
  name: "legal_name",
  company: "legal_name",
  aliases: "aliases",
  alias: "aliases",
  "trading names": "aliases",
  vat: "vat",
  "vat number": "vat",
  vat_number: "vat",
  reg_number: "reg_number",
  "reg number": "reg_number",
  registration: "reg_number",
  nip: "reg_number",
  cui: "reg_number",
  edrpou: "reg_number",
  krs: "reg_number",
  address: "address",
  "registered address": "address",
  country: "country",
  dc: "dc",
  "distribution center": "dc",
  "distribution centre": "dc",
  vas_eligible: "vas_eligible",
  "vas eligible": "vas_eligible",
  vas: "vas_eligible",
};

function truthy(v: string | undefined): boolean {
  if (!v) return false;
  return ["1", "true", "yes", "y", "x"].includes(v.trim().toLowerCase());
}

function splitAliases(v: string | undefined): string[] {
  if (!v || !v.trim()) return [];
  // Aliases may be ';' or '|' separated, or a JSON array.
  const t = v.trim();
  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
    } catch {
      /* fall through to delimiter split */
    }
  }
  return t
    .split(/[;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface ImportResult {
  version_id: string;
  row_count: number;
}

/** Parse account rows from raw CSV text (no DB write). Exposed for sample mode. */
export function accountsFromCsv(csvText: string): Account[] {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const colMap = header.map((h) => HEADER_ALIASES[h]);

  const accounts: Account[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const rec: Record<string, string> = {};
    header.forEach((_h, idx) => {
      const field = colMap[idx];
      if (field) rec[field] = (cells[idx] ?? "").trim();
    });

    const candidate = {
      account_id: rec.account_id || rec.legal_name || `row-${r}`,
      legal_name: rec.legal_name ?? "",
      aliases: splitAliases(rec.aliases),
      vat: rec.vat || null,
      reg_number: rec.reg_number || null,
      address: rec.address || null,
      country: rec.country || null,
      dc: rec.dc || null,
      vas_eligible: truthy(rec.vas_eligible),
    };
    if (!candidate.legal_name) continue; // skip rows with no name
    accounts.push(AccountSchema.parse(candidate));
  }
  return accounts;
}

/** Write a new account-base version + its account rows. Returns the version id. */
export function importAccountBase(
  db: DB,
  accounts: Account[],
  sourceFile: string | null,
  versionId?: string,
): ImportResult {
  const version_id = versionId ?? new Date().toISOString();
  const imported_at = new Date().toISOString();

  const insertVersion = db.prepare(
    `INSERT OR REPLACE INTO account_base_versions (version_id, imported_at, source_file, row_count)
     VALUES (?, ?, ?, ?)`,
  );
  const insertAccount = db.prepare(
    `INSERT OR REPLACE INTO accounts
       (account_id, version_id, legal_name, aliases, vat, reg_number, address, country, dc, vas_eligible)
     VALUES (@account_id, @version_id, @legal_name, @aliases, @vat, @reg_number, @address, @country, @dc, @vas_eligible)`,
  );

  const tx = db.transaction((accs: Account[]) => {
    insertVersion.run(version_id, imported_at, sourceFile, accs.length);
    for (const a of accs) {
      insertAccount.run({
        account_id: a.account_id,
        version_id,
        legal_name: a.legal_name,
        aliases: JSON.stringify(a.aliases),
        vat: a.vat,
        reg_number: a.reg_number,
        address: a.address,
        country: a.country,
        dc: a.dc,
        vas_eligible: a.vas_eligible ? 1 : 0,
      });
    }
  });
  tx(accounts);

  return { version_id, row_count: accounts.length };
}

/** Import an account base directly from a CSV file path. */
export function importAccountBaseFromFile(
  db: DB,
  filePath: string,
  versionId?: string,
): ImportResult {
  const csv = fs.readFileSync(filePath, "utf8");
  const accounts = accountsFromCsv(csv);
  return importAccountBase(db, accounts, filePath, versionId);
}

/** Load all accounts for a given version (decision-time snapshot). */
export function loadAccounts(db: DB, versionId: string): Account[] {
  const rows = db
    .prepare(`SELECT * FROM accounts WHERE version_id = ?`)
    .all(versionId) as Array<Record<string, unknown>>;
  return rows.map((row) =>
    AccountSchema.parse({
      account_id: row.account_id,
      legal_name: row.legal_name,
      aliases: row.aliases ? JSON.parse(row.aliases as string) : [],
      vat: row.vat ?? null,
      reg_number: row.reg_number ?? null,
      address: row.address ?? null,
      country: row.country ?? null,
      dc: row.dc ?? null,
      vas_eligible: !!row.vas_eligible,
    }),
  );
}

/** Return the most recently imported account-base version id, or null. */
export function latestAccountBaseVersion(db: DB): string | null {
  const row = db
    .prepare(
      `SELECT version_id FROM account_base_versions ORDER BY imported_at DESC LIMIT 1`,
    )
    .get() as { version_id: string } | undefined;
  return row?.version_id ?? null;
}

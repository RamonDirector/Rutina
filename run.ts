/**
 * run.ts — CLI entry point. Wires the harness.
 *
 * Commands:
 *   tsx run.ts import-accounts [--file data/authorized-accounts.csv]
 *   tsx run.ts scan [--source sample|manual|apify] [--marketplace Rozetka]
 *                   [--file <csv>] [--query "asics"] [--account-base <version>]
 *   tsx run.ts report --run <run_id>
 *
 * Sample mode runs end-to-end at €0:
 *   tsx run.ts import-accounts --file data/sample-accounts.csv
 *   tsx run.ts scan --source sample --marketplace Rozetka
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, closeDb } from "./db.js";
import {
  importAccountBaseFromFile,
  loadAccounts,
  latestAccountBaseVersion,
} from "./accountBase.js";
import { runPipeline } from "./harness.js";
import { renderReport } from "./report.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- tiny arg parser --------------------------------------------------------
function parseArgs(argv: string[]): {
  cmd: string;
  flags: Record<string, string>;
} {
  const cmd = argv[0] ?? "help";
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    }
  }
  return { cmd, flags };
}

const DEFAULT_ACCOUNTS_CSV = (): string => {
  const real = path.join(__dirname, "data", "authorized-accounts.csv");
  const sample = path.join(__dirname, "data", "sample-accounts.csv");
  return fs.existsSync(real) ? real : sample;
};

function help(): void {
  console.log(`grey-market-detector — Unauthorized Reseller Detection POC

Usage:
  tsx run.ts import-accounts [--file <csv>]      Import + version the account base
  tsx run.ts scan [options]                      Run a marketplace scan
  tsx run.ts report --run <run_id>               Re-render a report for a past run

scan options:
  --source       sample | manual | apify   (default: sample)
  --marketplace  marketplace name           (default: Rozetka)
  --file         CSV path (manual source)
  --query        search query (apify)
  --account-base account_base_version       (default: latest imported)
  --out          report output path
  --fair-price   reference fair price (enables counterfeit price-flag)

Examples:
  tsx run.ts import-accounts --file data/sample-accounts.csv
  tsx run.ts scan --source sample --marketplace Rozetka
`);
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const db = openDb();

  switch (cmd) {
    case "import-accounts": {
      const file = flags.file ?? DEFAULT_ACCOUNTS_CSV();
      const res = importAccountBaseFromFile(db, file);
      console.log(
        `Imported ${res.row_count} account(s) as version ${res.version_id} from ${file}`,
      );
      break;
    }

    case "scan": {
      const source = (flags.source ?? "sample") as "sample" | "manual" | "apify";
      const marketplace = flags.marketplace ?? "Rozetka";
      let version = flags["account-base"] ?? latestAccountBaseVersion(db) ?? "";
      if (!version) {
        // No account base yet — auto-import the sample so the demo never blocks.
        const res = importAccountBaseFromFile(db, DEFAULT_ACCOUNTS_CSV());
        version = res.version_id;
        console.log(
          `(no account base found — auto-imported sample: ${res.row_count} accounts, version ${version})`,
        );
      }
      const accounts = loadAccounts(db, version);
      if (accounts.length === 0) {
        throw new Error(
          `account base version ${version} has no accounts — run import-accounts first`,
        );
      }

      const result = await runPipeline(
        db,
        {
          marketplace,
          source,
          query: flags.query ?? null,
          filePath: flags.file,
          accountBaseVersion: version,
          accounts,
          reportPath: flags.out,
          fairPriceHint: flags["fair-price"] ? Number(flags["fair-price"]) : null,
        },
        (m) => console.log(m),
      );

      const s = result.summary;
      console.log(
        `\nDone. Scanned ${s.scanned} · unauthorized ${s.unauthorized} · review ${s.review} · authorized ${s.authorized} · cost €${s.costEur.toFixed(4)}`,
      );
      console.log(`Report: ${result.reportPath}`);
      break;
    }

    case "report": {
      const runId = flags.run;
      if (!runId) throw new Error("report requires --run <run_id>");
      // Recompute cost from stored decisions isn't tracked per-run here; pass 0
      // and note that re-rendering doesn't re-spend tokens.
      const { path: p } = renderReport(db, runId, 0, flags.out);
      console.log(`Report re-rendered: ${p}`);
      break;
    }

    default:
      help();
  }

  closeDb();
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : err);
  closeDb();
  process.exit(1);
});

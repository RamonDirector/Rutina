/**
 * harness.ts — the typed sequential harness.
 *
 * Each step validates its input with zod, runs, validates its output, then
 * passes it on; any failure halts the chain. Every step writes immutable
 * records to SQLite. The harness wires Steps 1→5 for a single run (Step 0,
 * account-base import, is run separately and referenced by version).
 *
 *   [1 Ingest] → [2 Extract identity] → [3 Classify] → [4 Case] → [5 Report]
 */
import crypto from "node:crypto";
import type { DB } from "./db.js";
import {
  RunSchema,
  type Account,
  type Source,
} from "./types.js";
import { ingest, type IngestOptions } from "./scraper.js";
import { extractAndStore } from "./identity.js";
import {
  classify,
  storeDecision,
  MODEL,
  PROMPT_VERSION,
  RULESET_VERSION,
} from "./classify.js";
import { upsertCase } from "./caseStore.js";
import { renderReport, type ReportSummary } from "./report.js";

export interface RunConfig {
  marketplace: string;
  source: Source;
  query?: string | null;
  filePath?: string;
  accountBaseVersion: string;
  accounts: Account[];
  reportPath?: string;
  fairPriceHint?: number | null;
}

export interface RunResult {
  runId: string;
  summary: ReportSummary;
  reportPath: string;
  costEur: number;
}

function toolVersions(): Record<string, string> {
  return {
    node: process.version,
    model: MODEL,
    ruleset: RULESET_VERSION,
    prompt: PROMPT_VERSION,
  };
}

/** Create the run manifest row (full provenance) and return its id. */
function createRun(db: DB, cfg: RunConfig): string {
  const run_id = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const run = RunSchema.parse({
    run_id,
    started_at: new Date().toISOString(),
    marketplace: cfg.marketplace,
    query: cfg.query ?? null,
    source: cfg.source,
    ruleset_version: RULESET_VERSION,
    prompt_version: PROMPT_VERSION,
    account_base_version: cfg.accountBaseVersion,
    tool_versions: toolVersions(),
  });
  db.prepare(
    `INSERT INTO runs
       (run_id, started_at, marketplace, query, source, ruleset_version, prompt_version, account_base_version, tool_versions)
     VALUES (@run_id, @started_at, @marketplace, @query, @source, @ruleset_version, @prompt_version, @account_base_version, @tool_versions)`,
  ).run({
    ...run,
    tool_versions: JSON.stringify(run.tool_versions),
  });
  return run_id;
}

/** Run the full Step 1→5 pipeline for one scan. */
export async function runPipeline(
  db: DB,
  cfg: RunConfig,
  log: (msg: string) => void = () => {},
): Promise<RunResult> {
  const runId = createRun(db, cfg);
  log(`run ${runId} — marketplace=${cfg.marketplace} source=${cfg.source}`);

  // Step 1 — Ingest (immutable capture).
  const ingestOpts: IngestOptions = {
    source: cfg.source,
    marketplace: cfg.marketplace,
    filePath: cfg.filePath,
    query: cfg.query ?? undefined,
  };
  const listings = await ingest(db, runId, ingestOpts);
  log(`  [1] ingested ${listings.length} listing(s)`);

  let totalCost = 0;
  const ctx = {
    db,
    runId,
    accounts: cfg.accounts,
    fairPriceHint: cfg.fairPriceHint ?? null,
  };

  for (const listing of listings) {
    // Step 2 — Extract seller identity.
    const identity = extractAndStore(db, listing);

    // Step 3 — Resolve & classify.
    const { decision, costEur } = await classify(ctx, listing, identity);
    storeDecision(db, decision);
    totalCost += costEur;

    // Step 4 — Assemble / update case.
    upsertCase(db, listing, decision);

    log(
      `  [3] ${listing.seller_name ?? "(unknown)"} → ${decision.decision} (${decision.method}, ${(
        decision.confidence * 100
      ).toFixed(0)}%)`,
    );
  }

  // Step 5 — Report.
  const { path: reportPath, summary } = renderReport(
    db,
    runId,
    totalCost,
    cfg.reportPath,
  );
  log(`  [5] report → ${reportPath}`);

  return { runId, summary, reportPath, costEur: totalCost };
}

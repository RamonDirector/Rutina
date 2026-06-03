/**
 * report.ts — Step 5: render the Phase-1 manager report as a self-contained
 * HTML file.
 *
 * Summary stats (scanned / authorized / unauthorized / review), the run's
 * config manifest (for traceability), the estimated run cost, and a table of
 * the unauthorized findings with seller, title, price, link, reasoning, and the
 * snapshot reference. No external assets — opens anywhere.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DB } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface DecisionRow {
  decision: string;
  type: string | null;
  confidence: number;
  method: string;
  matched_account_id: string | null;
  reasoning: string;
  url: string;
  title: string | null;
  price: number | null;
  currency: string | null;
  seller_name: string | null;
  snapshot_path: string | null;
}

export interface ReportSummary {
  runId: string;
  scanned: number;
  authorized: number;
  unauthorized: number;
  review: number;
  costEur: number;
}

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtPrice(p: number | null, c: string | null): string {
  if (p == null) return "—";
  return `${p.toLocaleString("en-GB", { maximumFractionDigits: 2 })} ${esc(c ?? "")}`.trim();
}

/** Gather the data for a run and write the HTML report. Returns the file path. */
export function renderReport(
  db: DB,
  runId: string,
  costEur: number,
  outPath?: string,
): { path: string; summary: ReportSummary } {
  const run = db.prepare(`SELECT * FROM runs WHERE run_id = ?`).get(runId) as
    | Record<string, unknown>
    | undefined;
  if (!run) throw new Error(`run not found: ${runId}`);

  const rows = db
    .prepare(
      `SELECT d.decision, d.type, d.confidence, d.method, d.matched_account_id, d.reasoning,
              l.url, l.title, l.price, l.currency, l.seller_name, l.snapshot_path
         FROM decisions d
         JOIN listings l ON l.listing_id = d.listing_id
        WHERE d.run_id = ?
        ORDER BY CASE d.decision WHEN 'unauthorized' THEN 0 WHEN 'review' THEN 1 ELSE 2 END,
                 d.confidence DESC`,
    )
    .all(runId) as DecisionRow[];

  const counts = { authorized: 0, unauthorized: 0, review: 0 };
  for (const r of rows) {
    if (r.decision === "authorized") counts.authorized++;
    else if (r.decision === "unauthorized") counts.unauthorized++;
    else counts.review++;
  }
  const scanned = rows.length;
  const hitRate = scanned ? ((counts.unauthorized / scanned) * 100).toFixed(1) : "0.0";

  const summary: ReportSummary = {
    runId,
    scanned,
    authorized: counts.authorized,
    unauthorized: counts.unauthorized,
    review: counts.review,
    costEur,
  };

  const unauthorized = rows.filter((r) => r.decision === "unauthorized");
  const review = rows.filter((r) => r.decision === "review");

  const findingRows = (list: DecisionRow[]) =>
    list
      .map(
        (r) => `
        <tr>
          <td class="seller">${esc(r.seller_name ?? "(unknown)")}</td>
          <td>${esc(r.title ?? "—")}</td>
          <td class="num">${fmtPrice(r.price, r.currency)}</td>
          <td><span class="badge ${esc(r.decision)}">${esc(r.decision)}</span>
              ${r.type && r.type !== "unauthorized_genuine" ? `<span class="type">${esc(r.type)}</span>` : ""}</td>
          <td class="method">${esc(r.method)} <span class="conf">${(r.confidence * 100).toFixed(0)}%</span></td>
          <td class="reason">${esc(r.reasoning)}</td>
          <td><a href="${esc(r.url)}" target="_blank" rel="noopener">offer ↗</a>${
            r.snapshot_path ? `<br><span class="snap">${esc(r.snapshot_path)}</span>` : ""
          }</td>
        </tr>`,
      )
      .join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Unauthorized Reseller Report — ${esc(run.marketplace)} — ${esc(runId)}</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b35;--txt:#e7e9ee;--mut:#9aa3b2;
        --red:#ff5d5d;--amber:#f5b13d;--green:#37c97f;--accent:#5b9dff;}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
       background:var(--bg);color:var(--txt);padding:2.5rem 1.5rem;}
  .wrap{max-width:1180px;margin:0 auto}
  h1{font-size:1.6rem;font-weight:700;letter-spacing:-.01em}
  .sub{color:var(--mut);margin:.35rem 0 2rem}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1rem;margin-bottom:1.25rem}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1.1rem 1.2rem}
  .card .k{color:var(--mut);font-size:.78rem;text-transform:uppercase;letter-spacing:.06em}
  .card .v{font-size:1.9rem;font-weight:700;margin-top:.2rem}
  .v.red{color:var(--red)}.v.amber{color:var(--amber)}.v.green{color:var(--green)}
  .manifest{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1rem 1.2rem;margin-bottom:2rem;
            color:var(--mut);font-size:.82rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.4rem 1.5rem}
  .manifest b{color:var(--txt);font-weight:600}
  h2{font-size:1.05rem;margin:1.6rem 0 .8rem}
  table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
  th,td{text-align:left;padding:.7rem .8rem;border-bottom:1px solid var(--line);vertical-align:top;font-size:.86rem}
  th{color:var(--mut);font-weight:600;text-transform:uppercase;letter-spacing:.05em;font-size:.72rem}
  tr:last-child td{border-bottom:none}
  td.num{white-space:nowrap}.seller{font-weight:600}
  .reason{color:var(--mut);max-width:380px}
  .method{white-space:nowrap;color:var(--mut)}.conf{color:var(--accent);font-weight:600}
  .badge{display:inline-block;padding:.12rem .5rem;border-radius:999px;font-size:.72rem;font-weight:700;text-transform:uppercase}
  .badge.unauthorized{background:rgba(255,93,93,.15);color:var(--red)}
  .badge.review{background:rgba(245,177,61,.15);color:var(--amber)}
  .badge.authorized{background:rgba(55,201,127,.15);color:var(--green)}
  .type{display:inline-block;margin-left:.3rem;font-size:.68rem;color:var(--amber)}
  a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
  .snap{color:var(--mut);font-size:.7rem;font-family:ui-monospace,monospace}
  .empty{color:var(--mut);padding:1rem 0}
  footer{color:var(--mut);font-size:.78rem;margin-top:2.5rem;border-top:1px solid var(--line);padding-top:1rem}
</style>
</head>
<body>
<div class="wrap">
  <h1>Unauthorized Reseller Detection — Manager Report</h1>
  <p class="sub">Marketplace: <b>${esc(run.marketplace)}</b> &nbsp;·&nbsp; Source: ${esc(run.source)} &nbsp;·&nbsp; Run started ${esc(run.started_at)}</p>

  <div class="cards">
    <div class="card"><div class="k">Offers scanned</div><div class="v">${scanned}</div></div>
    <div class="card"><div class="k">Unauthorized</div><div class="v red">${counts.unauthorized}</div></div>
    <div class="card"><div class="k">Needs review</div><div class="v amber">${counts.review}</div></div>
    <div class="card"><div class="k">Authorized</div><div class="v green">${counts.authorized}</div></div>
    <div class="card"><div class="k">Hit rate</div><div class="v">${hitRate}%</div></div>
    <div class="card"><div class="k">Run cost</div><div class="v">€${costEur.toFixed(4)}</div></div>
  </div>

  <div class="manifest">
    <div><b>run_id</b> ${esc(runId)}</div>
    <div><b>ruleset_version</b> ${esc(run.ruleset_version)}</div>
    <div><b>prompt_version</b> ${esc(run.prompt_version)}</div>
    <div><b>account_base_version</b> ${esc(run.account_base_version)}</div>
    <div><b>query</b> ${esc(run.query ?? "—")}</div>
    <div><b>cost note</b> LLM cost estimated from token usage (Haiku, est. rates)</div>
  </div>

  <h2>Unauthorized findings (${unauthorized.length})</h2>
  ${
    unauthorized.length
      ? `<table><thead><tr><th>Seller</th><th>Title</th><th>Price</th><th>Verdict</th><th>Method</th><th>Reasoning</th><th>Evidence</th></tr></thead><tbody>${findingRows(unauthorized)}</tbody></table>`
      : `<p class="empty">No unauthorized offers in this run.</p>`
  }

  <h2>Needs manual review (${review.length})</h2>
  ${
    review.length
      ? `<table><thead><tr><th>Seller</th><th>Title</th><th>Price</th><th>Verdict</th><th>Method</th><th>Reasoning</th><th>Evidence</th></tr></thead><tbody>${findingRows(review)}</tbody></table>`
      : `<p class="empty">Nothing pending review.</p>`
  }

  <footer>
    Generated ${new Date().toISOString()} · grey-market-detector POC ·
    Every verdict above is backed by an immutable snapshot, the full signal log, and (where used) the cached LLM prompt+response in <code>enforcement.db</code>.
    Re-running on the stored snapshots reproduces these decisions identically.
  </footer>
</div>
</body>
</html>`;

  const file = outPath ?? path.join(__dirname, "out", `report-${runId}.html`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html, "utf8");
  return { path: file, summary };
}

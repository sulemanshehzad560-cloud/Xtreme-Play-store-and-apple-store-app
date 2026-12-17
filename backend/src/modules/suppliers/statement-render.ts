import type { Statement } from "./supplier-accounts.js";

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
const money = (n: number) => n.toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Dubai" });
/** The last day the period covers (its end is exclusive). */
const lastDay = (iso: string) => day(new Date(new Date(iso).getTime() - 1).toISOString());

export const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  // Leading = + - @ would run as a formula in Excel; numbers are written without a sign prefix issue.
  const safe = typeof v === "number" ? s : /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "supplier";
export const statementFileName = (name: string | null, period: { from: string; to: string }, ext: string) =>
  `SOA-${name ? fileSafe(name) : "All-suppliers"}-${new Date(Date.parse(period.from) + 4 * 3600e3).toISOString().slice(0, 10)}.${ext}`;

const LINE_HEAD = ["Date", "Type", "Reference", "Description", "Staff hours", "Rate (AED/h)", "Work done (AED)", "Paid / deducted (AED)", "Balance due (AED)"];
const lineRow = (l: Statement["lines"][number]) => [day(l.date), l.type, l.reference, l.description, l.staffHours ?? "", l.rateAed ?? "", l.debitAed || "", l.creditAed || "", l.balanceAed];

/** CSV for one supplier, or for all of them (a summary first, then every supplier's lines). */
export function statementCsv(statements: Statement[], overall: boolean) {
  const out: unknown[][] = [];
  const p = statements[0]?.period;
  out.push(["Statement of account", overall ? "All suppliers" : statements[0]?.supplier.name ?? ""]);
  if (p) out.push(["Period", `${day(p.from)} to ${lastDay(p.to)}`]);
  out.push([]);
  if (overall) {
    out.push(["Supplier", "Opening balance (AED)", "Jobs", "Staff hours", "Work done (AED)", "Payments (AED)", "Adjustments (AED)", "Penalties (AED)", "Balance due (AED)"]);
    for (const s of statements) out.push([s.supplier.name, s.openingBalanceAed, s.totals.jobs, s.totals.staffHours, s.totals.workAed, s.totals.paymentsAed, s.totals.adjustmentsAed, s.totals.penaltiesAed, s.totals.closingBalanceAed]);
    out.push([]);
  }
  for (const s of statements) {
    if (overall) out.push([s.supplier.name]);
    out.push(overall ? ["Supplier", ...LINE_HEAD] : LINE_HEAD);
    const pre = overall ? [s.supplier.name] : [];
    out.push([...pre, p ? day(p.from) : "", "opening", "", "Balance brought forward", "", "", "", "", s.openingBalanceAed]);
    for (const l of s.lines) out.push([...pre, ...lineRow(l)]);
    out.push([...pre, "", "closing", "", "Balance due", s.totals.staffHours, "", s.totals.workAed, Math.round((s.totals.paymentsAed + s.totals.penaltiesAed) * 100) / 100, s.totals.closingBalanceAed]);
    out.push([]);
  }
  return "\ufeff" + out.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/** A branded, print-ready statement. "Save as PDF" in the print dialog gives the PDF. */
export function statementHtml(statements: Statement[], overall: boolean, generatedAt = new Date()) {
  const p = statements[0]?.period;
  const range = p ? `${day(p.from)} – ${lastDay(p.to)}` : "";
  const title = overall ? "All suppliers" : statements[0]?.supplier.name ?? "Supplier";
  const sum = (f: (s: Statement) => number) => Math.round(statements.reduce((a, s) => a + f(s) * 100, 0)) / 100;

  const summary = overall
    ? `<h2>Summary</h2>
      <table><thead><tr><th>Supplier</th><th class="n">Opening</th><th class="n">Jobs</th><th class="n">Staff hours</th><th class="n">Work done</th><th class="n">Payments</th><th class="n">Adjustments</th><th class="n">Penalties</th><th class="n">Balance due</th></tr></thead>
      <tbody>${statements
        .map(
          (s) =>
            `<tr><td><b>${esc(s.supplier.name)}</b>${s.supplier.active ? "" : ' <small class="muted">(paused)</small>'}</td><td class="n">${money(s.openingBalanceAed)}</td><td class="n">${s.totals.jobs}</td><td class="n">${s.totals.staffHours}</td><td class="n">${money(s.totals.workAed)}</td><td class="n">${money(s.totals.paymentsAed)}</td><td class="n">${money(s.totals.adjustmentsAed)}</td><td class="n">${money(s.totals.penaltiesAed)}</td><td class="n"><b>${money(s.totals.closingBalanceAed)}</b></td></tr>`,
        )
        .join("")}</tbody>
      <tfoot><tr><td>Total</td><td class="n">${money(sum((s) => s.openingBalanceAed))}</td><td class="n">${statements.reduce((a, s) => a + s.totals.jobs, 0)}</td><td class="n">${sum((s) => s.totals.staffHours)}</td><td class="n">${money(sum((s) => s.totals.workAed))}</td><td class="n">${money(sum((s) => s.totals.paymentsAed))}</td><td class="n">${money(sum((s) => s.totals.adjustmentsAed))}</td><td class="n">${money(sum((s) => s.totals.penaltiesAed))}</td><td class="n">${money(sum((s) => s.totals.closingBalanceAed))}</td></tr></tfoot></table>`
    : "";

  const section = (s: Statement) => `
    <section class="supplier">
      ${overall ? `<h2>${esc(s.supplier.name)}</h2>` : ""}
      <div class="boxes">
        <div><span>Opening balance</span><b>AED ${money(s.openingBalanceAed)}</b></div>
        <div><span>Work done · ${s.totals.jobs} job${s.totals.jobs === 1 ? "" : "s"} · ${s.totals.staffHours} h</span><b>AED ${money(s.totals.workAed)}</b></div>
        <div><span>Paid${s.totals.adjustmentsAed ? " & adjusted" : ""}${s.totals.penaltiesAed ? " · penalties" : ""}</span><b>AED ${money(s.totals.paymentsAed - s.totals.adjustmentsAed + s.totals.penaltiesAed)}</b></div>
        <div class="due"><span>Balance due${s.totals.closingBalanceAed < 0 ? " (supplier in credit)" : ""}</span><b>AED ${money(s.totals.closingBalanceAed)}</b></div>
      </div>
      ${s.jobsWithoutRate ? `<p class="warn">${s.jobsWithoutRate} job${s.jobsWithoutRate === 1 ? "" : "s"} had no hourly rate set for that day and count as AED 0. Set the rate in the dashboard and download again.</p>` : ""}
      <table>
        <thead><tr><th>Date</th><th>Reference</th><th>Description</th><th class="n">Staff h</th><th class="n">Rate</th><th class="n">Work done</th><th class="n">Paid / deducted</th><th class="n">Balance</th></tr></thead>
        <tbody>
          <tr class="sub"><td>${p ? day(p.from) : ""}</td><td></td><td>Balance brought forward</td><td></td><td></td><td></td><td></td><td class="n">${money(s.openingBalanceAed)}</td></tr>
          ${
            s.lines.length
              ? s.lines
                  .map(
                    (l) =>
                      `<tr class="${l.type}"><td>${day(l.date)}</td><td>${esc(l.reference)}</td><td>${esc(l.description)}</td><td class="n">${l.staffHours ?? ""}</td><td class="n">${l.rateAed == null ? (l.type === "job" ? "—" : "") : money(l.rateAed)}</td><td class="n">${l.debitAed ? money(l.debitAed) : ""}</td><td class="n">${l.creditAed ? money(l.creditAed) : ""}</td><td class="n">${money(l.balanceAed)}</td></tr>`,
                  )
                  .join("")
              : '<tr><td colspan="8" class="muted">No jobs, payments or adjustments in this period.</td></tr>'
          }
        </tbody>
        <tfoot><tr><td colspan="3">Balance due to ${esc(s.supplier.name)}</td><td class="n">${s.totals.staffHours}</td><td></td><td class="n">${money(s.totals.workAed)}</td><td class="n">${money(s.totals.paymentsAed + s.totals.penaltiesAed)}</td><td class="n">AED ${money(s.totals.closingBalanceAed)}</td></tr></tfoot>
      </table>
    </section>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Statement of account · ${esc(title)}</title>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
  :root { --navy:#0a1428; --gold:#c79a33; --gold-soft:#fbf4e2; --line:#e7e2d8; --muted:#687187; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:"Plus Jakarta Sans",system-ui,sans-serif; color:#1a2233; background:#f3f1ec; font-size:12.5px; }
  .bar { position:sticky; top:0; display:flex; gap:10px; justify-content:center; padding:12px; background:var(--navy); }
  .bar button { font:inherit; font-weight:700; border:0; border-radius:10px; padding:10px 18px; cursor:pointer; background:linear-gradient(135deg,#ecd08a,#c79a33); color:var(--navy); }
  .bar button.alt { background:rgba(255,255,255,.1); color:#fff; }
  .page { max-width:1000px; margin:20px auto; background:#fff; padding:36px 40px; border-radius:14px; box-shadow:0 10px 30px rgba(10,20,40,.08); }
  header { display:flex; justify-content:space-between; align-items:flex-start; gap:20px; padding-bottom:18px; border-bottom:3px solid var(--gold); }
  .brand { display:flex; gap:12px; align-items:center; }
  .brand img { width:54px; height:54px; border-radius:12px; object-fit:cover; }
  .brand b { display:block; letter-spacing:5px; color:var(--navy); font-size:18px; }
  .brand small { color:var(--muted); letter-spacing:2px; text-transform:uppercase; font-size:9.5px; font-weight:700; }
  .doc { text-align:right; }
  .doc h1 { margin:0; font-size:22px; color:var(--navy); letter-spacing:-.3px; }
  .doc p { margin:4px 0 0; color:var(--muted); }
  .to { margin:18px 0 6px; display:flex; justify-content:space-between; gap:20px; }
  .to b { color:var(--navy); font-size:15px; }
  .to .muted, .muted { color:var(--muted); }
  h2 { font-size:15px; color:var(--navy); margin:26px 0 10px; padding-left:10px; border-left:4px solid var(--gold); }
  .boxes { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:14px 0; }
  .boxes div { border:1px solid var(--line); border-radius:10px; padding:10px 12px; }
  .boxes span { display:block; color:var(--muted); font-size:11px; font-weight:600; }
  .boxes b { font-size:15px; color:var(--navy); }
  .boxes .due { background:var(--navy); border-color:var(--navy); }
  .boxes .due span { color:#c9cfdb; } .boxes .due b { color:#e3c169; }
  table { width:100%; border-collapse:collapse; margin-bottom:8px; }
  th { background:var(--navy); color:#dfe3ec; text-align:left; font-size:10.5px; text-transform:uppercase; letter-spacing:.5px; padding:8px; }
  td { padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  .n { text-align:right; white-space:nowrap; }
  tr.sub td { background:#f8f6f1; font-style:italic; }
  tr.payment td { background:#f2faf5; } tr.adjustment td { background:var(--gold-soft); } tr.penalty td { background:#fdeeee; }
  tfoot td { font-weight:800; color:var(--navy); border-top:2px solid var(--navy); border-bottom:0; }
  .warn { background:#fdf1dc; color:#8a5600; padding:8px 12px; border-radius:8px; font-weight:600; }
  section.supplier + section.supplier { margin-top:26px; }
  footer { margin-top:28px; padding-top:12px; border-top:1px solid var(--line); color:var(--muted); font-size:11px; display:flex; justify-content:space-between; gap:20px; }
  @media print {
    body { background:#fff; } .bar { display:none; } .page { box-shadow:none; margin:0; padding:0; max-width:none; border-radius:0; }
    th, .boxes .due, tr.payment td, tr.adjustment td, tr.sub td { -webkit-print-color-adjust:exact; print-color-adjust:exact; }
    section.supplier { break-inside:auto; } tr { break-inside:avoid; } thead { display:table-header-group; }
    ${overall ? "section.supplier { break-before:page; }" : ""}
  }
  @page { size:A4; margin:14mm; }
</style></head><body>
<div class="bar"><button onclick="window.print()">⬇ Save as PDF / Print</button><button class="alt" onclick="window.close()">Close</button></div>
<div class="page">
  <header>
    <div class="brand"><img src="/brand/logo.png" alt=""><div><b>XTREME</b><small>Facilities Management</small></div></div>
    <div class="doc"><h1>Statement of Account</h1><p>${esc(range)}</p><p>Issued ${esc(day(generatedAt.toISOString()))}</p></div>
  </header>
  <div class="to">
    <div><span class="muted">${overall ? "Covering" : "Supplier"}</span><br><b>${esc(title)}</b>${
      !overall && statements[0]
        ? `${statements[0].supplier.contactName ? `<br>${esc(statements[0].supplier.contactName)}` : ""}${statements[0].supplier.contactPhone ? `<br>${esc(statements[0].supplier.contactPhone)}` : ""}${statements[0].supplier.email ? `<br>${esc(statements[0].supplier.email)}` : ""}`
        : `<br><span class="muted">${statements.length} supplier${statements.length === 1 ? "" : "s"}</span>`
    }</div>
    <div style="text-align:right"><span class="muted">${overall ? "Total balance due" : "Balance due"}</span><br><b style="font-size:20px">AED ${money(sum((s) => s.totals.closingBalanceAed))}</b>${
      !overall && statements[0]?.currentRateAed != null ? `<br><span class="muted">Current rate AED ${money(statements[0].currentRateAed)} per staff hour</span>` : ""
    }</div>
  </div>
  ${summary}
  ${statements.map(section).join("")}
  <footer><span>Work done = staff hours on completed jobs × the hourly rate in force that day, less payments, adjustments and lateness penalties. Balance due is what Xtreme owes the supplier.</span><span>Xtreme Facilities Management · Abu Dhabi</span></footer>
</div></body></html>`;
}

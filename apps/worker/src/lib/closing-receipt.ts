/**
 * The receipt PDF for one acceptance (lib/closing.ts): what was accepted,
 * by whom, when, the page version, and the record's fingerprint. Printed by
 * the same browser as the PDF export (lib/og-render.ts renderPdf) and kept
 * in R2 at pages/<id>/receipts/<acceptance>.pdf, so each receipt is
 * rendered once.
 *
 * Every value from a viewer or the owner is escaped here; the drawn
 * signature is redrawn from validated numbers (lib/closing.ts drawnPath),
 * never copied in as markup. The page has no scripts and loads nothing.
 *
 * No Workers-only imports, so tests load it directly.
 */

import { RECEIPT_NOTE, drawnPath, DRAWN_HEIGHT, DRAWN_WIDTH } from "./closing.ts";
import { accountAcceptanceIds } from "./closing-store.ts";

export const receiptPrefix = (pageId: string): string => `pages/${pageId}/receipts/`;
export const receiptKey = (pageId: string, acceptanceId: string): string => `${receiptPrefix(pageId)}${acceptanceId}.pdf`;

/**
 * Delete the receipt files of every acceptance on an account's pages
 * (account deletion), before the rows go. Throws when any delete fails, so
 * the caller stops and the rows stay for a retry: never a receipt file
 * without its record. Answers how many files were asked to go.
 */
export async function forgetAccountReceipts(db: D1Database, bucket: R2Bucket, ownerId: number): Promise<number> {
  const keys = (await accountAcceptanceIds(db, ownerId)).map((r) => receiptKey(r.pageId, r.id));
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
  return keys.length;
}

/** Delete every receipt of a page (page deletion). */
export async function forgetReceipts(bucket: R2Bucket, pageId: string): Promise<void> {
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const list = await bucket.list({ prefix: receiptPrefix(pageId), cursor });
    const keys = list.objects.map((o) => o.key);
    if (keys.length > 0) await bucket.delete(keys);
    if (!list.truncated) return;
    cursor = (list as { cursor?: string }).cursor;
    if (cursor === undefined) return;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A date as people read it, in UTC: 1 Dec 2026, 14:05 UTC. */
export function utcWords(ms: number): string {
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

export type ReceiptInput = {
  acceptanceId: string;
  pageTitle: string;
  pageUrl: string;
  name: string;
  email: string;
  signature: string;
  drawn: number[][] | null;
  version: string;
  acceptedAt: number;
  ipKey: string;
  statement: string;
  fingerprint: string;
  /** Which of the page's acceptances this is, and how many it asks for. */
  position: number;
  signers: number;
};

/** The receipt as one self-contained HTML document. */
export function receiptHtml(r: ReceiptInput): string {
  const group = (s: string) => s.replace(/(.{4})(?=.)/g, "$1 ");
  const drawn = r.drawn === null
    ? ""
    : `<div class="drawn"><svg viewBox="0 0 ${DRAWN_WIDTH} ${DRAWN_HEIGHT}" width="${DRAWN_WIDTH}" height="${DRAWN_HEIGHT}" aria-label="Drawn signature"><path d="${drawnPath(r.drawn)}" fill="none" stroke="#111" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Drawn signature</span></div>`;
  const rows: Array<[string, string]> = [
    ["Page", r.pageTitle],
    ["Link", r.pageUrl],
    ["Page version", r.version],
    ["Accepted by", r.name],
    ["Email", r.email],
    ["Accepted at", utcWords(r.acceptedAt)],
    ["Signer", r.signers > 1 ? `${r.position} of ${r.signers}` : "1 of 1"],
    ["Network key", `${r.ipKey} (a keyed hash of the address it came from; the address itself isn't kept)`],
    ["Record", r.acceptanceId],
    ["Fingerprint", group(r.fingerprint)],
  ];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Acceptance record · ${esc(r.pageTitle)}</title>
<style>
@page{margin:18mm 16mm}
*{box-sizing:border-box}
body{margin:0;font:13px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#18181b;background:#fff}
.top{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #e4e4e7;padding-bottom:10px;margin-bottom:20px}
.brand{font-weight:600;font-size:14px;letter-spacing:-.01em}
.kind{color:#71717a;font-size:12px}
h1{font-size:22px;font-weight:600;letter-spacing:-.01em;margin:0 0 4px}
.sub{color:#52525b;margin:0 0 22px}
.sig{border:1px solid #e4e4e7;border-radius:10px;padding:18px 20px;margin:0 0 22px}
.sig .typed{font-family:'Snell Roundhand','Brush Script MT','Segoe Script','Apple Chancery',cursive;font-size:30px;line-height:1.2;color:#111;word-break:break-word}
.sig .line{border-top:1px solid #a1a1aa;margin-top:6px;padding-top:6px;color:#71717a;font-size:11px}
.drawn{margin-top:12px}
.drawn svg{display:block;max-width:100%;height:auto;border-bottom:1px solid #d4d4d8}
.drawn span{color:#71717a;font-size:11px}
table{width:100%;border-collapse:collapse;margin:0 0 22px}
th,td{text-align:left;vertical-align:top;padding:7px 0;border-bottom:1px solid #f1f1f3}
th{width:150px;color:#71717a;font-weight:500;font-size:12px}
td{word-break:break-word;overflow-wrap:anywhere}
.statement{background:#f6f6f7;border-radius:8px;padding:12px 14px;margin:0 0 18px}
.statement b{display:block;font-size:11px;color:#71717a;font-weight:500;margin-bottom:4px;text-transform:uppercase;letter-spacing:.04em}
.note{color:#71717a;font-size:11px;line-height:1.5}
</style>
</head>
<body>
<div class="top"><span class="brand">aired</span><span class="kind">Acceptance record</span></div>
<h1>${esc(r.pageTitle)}</h1>
<p class="sub">Accepted by ${esc(r.name)} on ${esc(utcWords(r.acceptedAt))}.</p>
<div class="sig"><div class="typed">${esc(r.signature)}</div><div class="line">Typed signature</div>${drawn}</div>
<div class="statement"><b>What they agreed to</b>${esc(r.statement)}</div>
<table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
<p class="note">${esc(RECEIPT_NOTE)} The page version is the stored copy of the page they had open; the owner can change the page afterwards, and the version shows which copy this record is about.</p>
</body>
</html>`;
}

/** The receipt's file name: acceptance-<page-title>-<name>.pdf, letters and digits only. */
export function receiptFilename(title: string | null, name: string): string {
  const slug = (s: string) => s.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[\s_-]+/g, "-").slice(0, 40).replace(/-+$/, "");
  const parts = ["acceptance", slug(title ?? ""), slug(name)].filter((p) => p !== "");
  return `${parts.join("-")}.pdf`;
}

import { getDocFile } from "./docs-store.ts";
import { DOC_DOWNLOAD_GRANT_SECONDS, DOC_LIMITS, DOC_VIEW_GRANT_SECONDS } from "./doc-limits.ts";
import { docConfig, docConfigScript, docFileUrl, mintFileGrant, servedIsDoc, type FileVia } from "./documents.ts";
import { pageGate, usableSecret } from "./collect-token.ts";

/**
 * For routes/viewer.ts: the config a document's viewer needs (lib/documents.ts),
 * or "" for any other page. Only a page D1 knows as a document gets one, so
 * HTML that merely copies the viewer's markup gets no link to any file.
 * The links are signed for the page and its gate as served now; the
 * download link only when downloads are allowed (the owner's switch, and
 * the room's when opened through one).
 */
export async function docViewFor(o: {
  db: D1Database;
  secret: string;
  origin: string;
  id: string;
  html: string;
  /** The page's gate material (lib/access-list.ts gateMaterial). */
  gate: string | null;
  download: boolean;
  /** How this view was reached: the page, its owner, or a room (the file route checks the room again). */
  via: FileVia;
  plan: "free" | "pro";
  nowMs: number;
}): Promise<{ isDoc: boolean; script: string }> {
  if (!servedIsDoc(o.html) || !usableSecret(o.secret)) return { isDoc: false, script: "" };
  const doc = await getDocFile(o.db, o.id, o.nowMs);
  if (doc === null) return { isDoc: false, script: "" };
  const gate = await pageGate(o.secret, o.id, o.gate);
  const nowSec = Math.floor(o.nowMs / 1000);
  const view = await mintFileGrant(o.secret, o.id, nowSec + DOC_VIEW_GRANT_SECONDS, gate, false, o.via);
  const file = docFileUrl(o.origin, o.id, view);
  const download = o.download ? docFileUrl(o.origin, o.id, await mintFileGrant(o.secret, o.id, nowSec + DOC_DOWNLOAD_GRANT_SECONDS, gate, true, o.via), true) : null;
  return { isDoc: true, script: docConfigScript(docConfig(o.origin, file, download, DOC_LIMITS[o.plan].maxPages)) };
}

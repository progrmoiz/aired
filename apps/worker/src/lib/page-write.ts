import { kvKeys, parseMetadata, serializeMetadata } from "@aired/core";
import { deletePageShares } from "./workspace-store.ts";
import type { PageMetadata } from "@aired/core";
import {
  getPageRow,
  insertPageRowWithin,
  isLive,
  markPageDeleted,
  metadataFromRow,
  removePageRow,
  resolvePage,
  rowFromMetadata,
  updatePageContent,
  updatePageOptions,
  type PageOptionsColumns,
  type PageRow,
  type PlanCaps,
} from "./pages-store.ts";
import { forgetShots } from "./og-render.js";
import { expiryAfterUpdate } from "./free-limits.ts";
import { thumbKey } from "./thumbnail.ts";
import { isPinHash } from "./pin-hash.js";
import { kindOf, sidecarKey, writeSidecar, type DocSidecar } from "./page-content.ts";
import { deletePageCollectData } from "./collect-store.ts";
import { deletePageVersions, recordFirstVersion, saveVersion, trimVersions, UNKNOWN_AUTHOR, type VersionAuthor } from "./page-versions.ts";
import { VERSION_LIMITS } from "./version-limits.ts";
import { getEntitlements } from "./entitlements.js";
import { deletePageAccessData } from "./access-store.ts";
import { deletePageOpens } from "./opens-store.ts";
import { deletePageClosing } from "./closing-store.ts";
import { forgetReceipts } from "./closing-receipt.ts";
import { deletePageSources } from "./source-store.ts";
import { dropPageViewers } from "./viewer-sources.ts";
import { pendingPageRevokes, sendRevokes, type PendingRevoke } from "./source-revoke.ts";
import { deletePageDb } from "./db-store.ts";
import { pushToRoom } from "./room-push.ts";
import { deletePageLibraryData, setPageForm } from "./library-store.ts";
import { usesDataLayer } from "./collect-runtime.ts";
import { deletePageComments } from "./comments-store.ts";
import { dropSets, entryPutOptions, setOf } from "./site-store.ts";
import { deletePageGallery } from "./gallery.ts";

/**
 * The one way every route creates, updates, deletes or looks up a page in
 * storage (the rules around it are lib/pages-service.ts, which routes/api.ts
 * and, through it, the MCP use). D1 `pages` is written first and decides;
 * then R2 holds the HTML and KV `page:<id>` the viewer's cached copy.
 *
 * The KV owner and project indexes (`pages_by_owner:`,
 * `pages_by_owner_project:`, `projects_by_owner:`) and D1 `page_claims` are
 * no longer written: D1 `pages` replaced them, and nothing reads them for
 * decisions. Rolling back past this needs the old keys rebuilt
 * (docs/pages-in-d1.md, "Retiring the old copies").
 */

export type PageEnv = { PAGES_KV: KVNamespace; PAGES_BUCKET: R2Bucket; DB: D1Database; BILLING_ENABLED?: string; PAGE_ROOM?: DurableObjectNamespace; SOURCES_KEY?: string; SITE_ORIGIN?: string };

export const HTML_TYPE = { httpMetadata: { contentType: "text/html; charset=utf-8" } };

export type LoadedPage = {
  row: PageRow;
  /** The KV cache record, or null if it's missing or unreadable. */
  kv: PageMetadata | null;
};

/**
 * A live page: its D1 row (made from the KV record if it has none yet) and
 * its KV record. Null if it doesn't exist, was deleted or has expired.
 * Throws on a D1 error, so callers fail closed.
 */
export async function loadPage(env: PageEnv, id: string, now = Date.now()): Promise<LoadedPage | null> {
  const raw = await env.PAGES_KV.get(kvKeys.page(id));
  const kv = raw === null ? null : parseMetadata(raw);
  const row = await resolvePage(env.DB, id, kv, now);
  if (row === null || !isLive(row, now)) return null;
  return { row, kv };
}

/** The KV cache record for a row, keeping the view count it has now. */
function cacheRecord(row: PageRow, kv: PageMetadata | null): PageMetadata {
  return { ...metadataFromRow(row, kv?.readCount ?? 0), ...(kv !== null ? { pin: kv.pin } : {}) };
}

function kvOptions(expiresAt: number | null, now: number): KVNamespacePutOptions {
  // KV refuses a TTL under 60 seconds; such a page is about to go anyway.
  return expiresAt === null ? {} : { expiration: Math.max(Math.floor(expiresAt / 1000), Math.floor(now / 1000) + 60) };
}

export class StorageUnavailable extends Error {}

/** A write the Free plan's caps stopped (lib/free-limits.ts), checked inside the write itself. */
export class PlanLimitReached extends Error {}

const limitHit = (err: unknown) => (err instanceof Error ? err.message : String(err)).includes("limit exceeded");

/**
 * Create a page: its D1 row, then R2, then the KV cache record. A failure undoes what was written and throws, so
 * no half-made page is left behind; a storage failure or "limit exceeded"
 * becomes StorageUnavailable (503). The row goes first so an id that is
 * somehow taken fails before anything of the other page is overwritten.
 */
export async function createPage(
  env: PageEnv,
  page: PageMetadata,
  html: string,
  now = Date.now(),
  /** Markdown source or deck notes, kept beside the HTML (lib/page-content.ts). */
  sidecar: DocSidecar | null = null,
  /** Who published it, for the page's history (lib/page-versions.ts). */
  author: VersionAuthor = UNKNOWN_AUTHOR,
  /** The Free plan's caps the owner must stay under, held in the insert itself; null for none. */
  caps: PlanCaps | null = null,
  /** A multi-file site's live file set, written beside index.html first (lib/site-store.ts). */
  site: { set: string } | null = null,
): Promise<R2Object | null> {
  const row = rowFromMetadata(page, null, now);
  let inserted: "ok" | "taken" | "limit";
  try {
    inserted = await insertPageRowWithin(env.DB, row, caps, now);
  } catch (err) {
    throw new StorageUnavailable(`pages insert failed: ${String(err)}`);
  }
  if (inserted === "limit") throw new PlanLimitReached("the owner is at a Free plan cap");
  if (inserted === "taken") throw new Error(`page id ${page.id} is already taken`);
  let htmlObj: R2Object | null;
  try {
    htmlObj = await env.PAGES_BUCKET.put(`pages/${page.id}/index.html`, html, site !== null ? entryPutOptions(site) : HTML_TYPE);
    if (sidecar !== null) await writeSidecar(env.PAGES_BUCKET, page.id, sidecar);
  } catch (err) {
    await Promise.all([
      env.PAGES_BUCKET.delete([`pages/${page.id}/index.html`, sidecarKey(page.id)]).catch(() => {}),
      removePageRow(env.DB, page.id).catch(() => {}),
    ]);
    if (limitHit(err)) throw new StorageUnavailable(String(err));
    throw err;
  }
  try {
    await env.PAGES_KV.put(kvKeys.page(page.id), serializeMetadata(page), kvOptions(row.expiresAt, now));
  } catch (err) {
    await Promise.all([
      env.PAGES_BUCKET.delete([`pages/${page.id}/index.html`, sidecarKey(page.id)]).catch(() => {}),
      removePageRow(env.DB, page.id).catch(() => {}),
    ]);
    if (limitHit(err)) throw new StorageUnavailable(String(err));
    throw err;
  }
  // Version 1 in the page's history. If this fails, the first update adds it
  // (as published before history was kept), so the page is fine either way.
  try {
    await recordFirstVersion(env.DB, page.id, { size: row.size, title: row.title, kind: kindOf(sidecar) }, author, now);
  } catch (err) {
    console.error({ event: "version_first_failed", id: page.id, error: String(err) });
  }
  await markForm(env, page.id, html, now);
  return htmlObj;
}

/**
 * New HTML for a live page: D1 first (title, size, a fresh expiry unless
 * permanent), then R2, then the KV record rebuilt from the row (so even a
 * missing or stale cache entry comes back right). Returns the new record
 * and the HTML's etag, for the screenshot.
 *
 * The row is read again after the writes. If a delete marked it in the
 * meantime, what this update wrote is removed again, so a deleted page
 * can't come back. If a claim changed its owner or token, the KV record is
 * rebuilt from the row as it is now.
 *
 * Every update keeps what it replaces: before the new HTML is written, the
 * old HTML and sidecar are copied to a version (lib/page-versions.ts), and
 * afterwards the page is trimmed to its owner's plan (lib/version-limits.ts).
 * If history can't be written the update still goes through, logged as
 * version_save_failed. `version` in the answer is the new live version's
 * number (null in that case).
 */
export async function updatePage(
  env: PageEnv,
  page: LoadedPage,
  html: string,
  title: string | null,
  now = Date.now(),
  /** The new content's sidecar; null removes an old one (lib/page-content.ts). */
  sidecar: DocSidecar | null = null,
  /** Who is updating, for the page's history. */
  author: VersionAuthor = UNKNOWN_AUTHOR,
  /**
   * A multi-file site's new file set: this write makes it live (lib/site-store.ts).
   * "live": keep whatever set is live right when index.html is written (a restore).
   */
  site: { set: string } | "live" | null = null,
): Promise<{ metadata: PageMetadata; expiresAt: string | null; htmlEtag: string | null; version: number | null }> {
  const { row, kv } = page;
  // Permanent stays permanent; else 7 days from now, as always, but a page
  // without an account never runs past 30 days this way (lib/free-limits.ts).
  const expiresAt = expiryAfterUpdate(row, now);
  const updated: PageRow = { ...row, title: title ?? row.title, size: new TextEncoder().encode(html).byteLength, expiresAt, updatedAt: now };
  if (!(await updatePageContent(env.DB, row.id, { title: updated.title, size: updated.size, expiresAt }, now))) {
    throw new Error("page was deleted during the update");
  }
  const plan = (await getEntitlements(env, row.ownerId)).paid ? "pro" : "free";
  let version: number | null = null;
  try {
    ({ current: version } = await saveVersion(
      env,
      row.id,
      { size: row.size, title: row.title },
      { size: updated.size, title: updated.title, kind: kindOf(sidecar) },
      author,
      plan,
      now,
      html,
    ));
  } catch (err) {
    console.error({ event: "version_save_failed", id: row.id, error: String(err) });
  }
  // Read as late as it can be, so a site update that landed meanwhile keeps its new set.
  const keep = site === "live" ? setOf(await env.PAGES_BUCKET.head(`pages/${row.id}/index.html`)) : null;
  const entrySite = site === "live" ? (keep !== null ? { set: keep } : null) : site;
  const htmlObj = await env.PAGES_BUCKET.put(`pages/${row.id}/index.html`, html, entrySite !== null ? entryPutOptions(entrySite) : HTML_TYPE);
  await writeSidecar(env.PAGES_BUCKET, row.id, sidecar);
  const metadata = cacheRecord(updated, kv);
  await env.PAGES_KV.put(kvKeys.page(row.id), serializeMetadata(metadata), kvOptions(expiresAt, now));

  const after = await getPageRow(env.DB, row.id);
  if (after === null || after.deletedAt !== null) {
    await removeContent(env, row.id);
    throw new Error("page was deleted during the update");
  }
  // A claim, or a settings change (PIN, "only these people") that landed
  // while this update ran: the record follows the row as it is now, so a
  // page made private meanwhile can't be left public in KV.
  if (after.ownerId !== updated.ownerId || after.tokenHash !== updated.tokenHash || after.access !== updated.access || after.pin !== updated.pin) {
    await refreshCache(env.PAGES_KV, after, now);
  }
  await markForm(env, row.id, html, now);
  // The oldest versions past the plan's count go; housekeeping retries a failure.
  try {
    await trimVersions(env, row.id, VERSION_LIMITS[plan].versions);
  } catch (err) {
    console.error({ event: "version_trim_failed", id: row.id, error: String(err) });
  }
  // Open tabs reload now, through the page's room (lib/live-reload.ts); never throws.
  if (htmlObj?.etag) await pushToRoom(env, row.id, { t: "reload", etag: htmlObj.etag });
  return { metadata, expiresAt: metadata.expiresAt, htmlEtag: htmlObj?.etag ?? null, version };
}

/** Whether the page's HTML uses the data layer, for the dashboard's "Has form" filter. Best-effort. */
async function markForm(env: PageEnv, id: string, html: string, now: number): Promise<void> {
  try {
    await setPageForm(env.DB, id, usesDataLayer(html), now);
  } catch (err) {
    console.error({ event: "page_form_mark_failed", id, error: String(err) });
  }
}

/**
 * New settings for a live page (set_options, PATCH /api/pages/:id). D1
 * first, writing only the columns that change; then the row is read back
 * and the KV record rebuilt from it, so the viewer sees the new PIN, view
 * limit, title and expiry, and a concurrent change to another setting
 * isn't undone. The PIN comes from the row too, never from a possibly
 * stale KV copy, except a PIN still stored as typed in KV that the viewer
 * hasn't rehashed yet. The HTML in R2 is left alone.
 *
 * As in updatePage, the row is read again after the KV write: if a delete
 * marked it in between, the record is removed again. Throws PageGone when
 * the page was deleted or expired before the write.
 */
export class PageGone extends Error {}

export async function setPageOptions(
  env: PageEnv,
  page: LoadedPage,
  change: PageOptionsColumns,
  now = Date.now(),
  /** The Free plan's caps, held in the update itself (lib/free-limits.ts); null for none. */
  caps: PlanCaps | null = null,
): Promise<{ row: PageRow; metadata: PageMetadata }> {
  const { row, kv } = page;
  if (!(await updatePageOptions(env.DB, row.id, change, now, caps))) {
    // Nothing changed: the page went, or a cap stopped it (another write got the last place).
    if (caps !== null) {
      const now2 = await getPageRow(env.DB, row.id);
      if (now2 !== null && isLive(now2, now)) throw new PlanLimitReached("the owner is at a Free plan cap");
    }
    throw new PageGone("page was deleted or expired");
  }
  const written = await getPageRow(env.DB, row.id);
  if (written === null || !isLive(written, now)) throw new PageGone("page was deleted during the change");
  const legacyPin = change.pin === undefined && kv !== null && kv.pin !== null && !isPinHash(kv.pin) ? kv.pin : null;
  const record = (r: PageRow): PageMetadata => ({ ...metadataFromRow(r, kv?.readCount ?? 0), ...(legacyPin !== null ? { pin: legacyPin } : {}) });
  const metadata = record(written);
  await env.PAGES_KV.put(kvKeys.page(row.id), serializeMetadata(metadata), kvOptions(written.expiresAt, now));

  const after = await getPageRow(env.DB, row.id);
  if (after === null || after.deletedAt !== null) {
    await env.PAGES_KV.delete(kvKeys.page(row.id)).catch(() => {});
    throw new PageGone("page was deleted during the change");
  }
  // Something else changed the row meanwhile (another set_options, a claim):
  // the record follows the row as it is now.
  if (after.updatedAt !== written.updatedAt && isLive(after, now)) {
    await env.PAGES_KV.put(kvKeys.page(row.id), serializeMetadata(record(after)), kvOptions(after.expiresAt, now));
  }
  // A new PIN or a change of who may open it ends every open tab's socket
  // (their tokens no longer match the gate). Never throws.
  if (change.pin !== undefined || change.access !== undefined) await pushToRoom(env, row.id, { t: "gate" });
  // A new view limit or expiry: open tabs reconnect, and the socket route
  // checks the page again (and gives them the new closing time).
  else if (change.reads !== undefined || change.expiresAt !== undefined || change.permanent !== undefined) await pushToRoom(env, row.id, { t: "recheck" });
  return { row: after, metadata };
}

/** A page's HTML, its sidecar and KV record, a few tries before giving up. */
async function removeContent(env: PageEnv, id: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      // A PDF document's original file goes too (lib/documents.ts).
      await Promise.all([env.PAGES_BUCKET.delete([`pages/${id}/index.html`, sidecarKey(id), `pages/${id}/file.pdf`]), env.PAGES_KV.delete(kvKeys.page(id))]);
      return;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

/**
 * Delete a page. The row is marked deleted first, so from then on no token
 * works and no update can bring it back (updatePage re-checks). Then its
 * HTML and KV record go; if that keeps failing, it's handed to `later`
 * (waitUntil) and logged, since the page is already deleted for every API.
 * Screenshots follow, best-effort. Throws only if the row can't be marked:
 * nothing has changed then, and a retry works. `contentRemoved` is false
 * when the HTML or KV record is still there (the viewer serves from those),
 * so a caller can say so; removeLeftovers finishes the job.
 */
export async function deletePage(env: PageEnv, page: LoadedPage, later: (work: Promise<unknown>) => void, now = Date.now()): Promise<{ contentRemoved: boolean }> {
  const { row } = page;
  await markPageDeleted(env.DB, row.id, now);
  let contentRemoved = true;
  try {
    await removeContent(env, row.id);
  } catch (err) {
    contentRemoved = false;
    console.error({ event: "page_delete_cleanup_retry", id: row.id, error: String(err) });
    later(
      new Promise((r) => setTimeout(r, 5_000))
        .then(() => removeContent(env, row.id))
        .catch((e) => console.error({ event: "page_delete_cleanup_failed", id: row.id, error: String(e) })),
    );
  }
  // A multi-file site's files (lib/site-store.ts). The expired-page sweep catches a failure here.
  try {
    await dropSets(env.PAGES_BUCKET, row.id, null);
  } catch (err) {
    console.error("site files cleanup failed on delete", { id: row.id, err });
  }
  try {
    await forgetShots(env, row.id);
    // And its custom thumbnail (lib/thumbnail.ts).
    await env.PAGES_BUCKET.delete(thumbKey(row.id));
  } catch (err) {
    console.error("screenshot cleanup failed on delete", { id: row.id, err });
  }
  // Who it was shared with (lib/workspace-store.ts page_shares).
  try {
    await deletePageShares(env.DB, row.id);
  } catch (err) {
    console.error("share cleanup failed on delete", { id: row.id, err });
  }
  // What viewers saved and the live data go too. If this fails, hourly
  // housekeeping deletes them (lib/collect-store.ts pruneCollectData).
  try {
    await deletePageCollectData(env.DB, row.id);
  } catch (err) {
    console.error("collect data cleanup failed on delete", { id: row.id, err });
  }
  // Its history goes too: the version files, then their rows. If this
  // fails, hourly housekeeping finds the rows of a deleted page
  // (lib/page-versions.ts pruneVersions).
  try {
    await deletePageVersions(env, row.id);
  } catch (err) {
    console.error("version cleanup failed on delete", { id: row.id, err });
  }
  // Its "only these people" list, codes and visit log. Housekeeping catches a failure here too.
  try {
    await deletePageAccessData(env.DB, row.id);
  } catch (err) {
    console.error("access data cleanup failed on delete", { id: row.id, err });
  }
  // Out of the public gallery, with its hearts and reports (lib/gallery.ts). Housekeeping catches a failure.
  try {
    await deletePageGallery(env.DB, row.id);
  } catch (err) {
    console.error("gallery cleanup failed on delete", { id: row.id, err });
  }
  // Its recipient links, opens and open alerts. Housekeeping catches a failure here too.
  try {
    await deletePageOpens(env.DB, row.id);
  } catch (err) {
    console.error("opens cleanup failed on delete", { id: row.id, err });
  }
  // Its acceptances (and their receipt PDFs), leads and CTA clicks (lib/closing-store.ts
  // pruneClosing catches a failure here).
  try {
    await deletePageClosing(env.DB, row.id);
    await forgetReceipts(env.PAGES_BUCKET, row.id);
  } catch (err) {
    console.error("closing tools cleanup failed on delete", { id: row.id, err });
  }
  // Its data sources (and their encrypted tokens). Housekeeping catches a failure here too.
  // Viewers' own sign-ins and rows go first, while their sources still say whose they are.
  // Their access tokens are read before they go and revoked at the provider afterwards,
  // in the background (lib/source-revoke.ts), so deleting never waits on a provider.
  let revokes: PendingRevoke[] = [];
  try {
    revokes = await pendingPageRevokes(env, row.id);
  } catch (err) {
    console.error("viewer token revocation lookup failed on delete", { id: row.id, err });
  }
  try {
    await dropPageViewers(env, row.id);
  } catch (err) {
    console.error("viewer source cleanup failed on delete", { id: row.id, err });
  }
  if (revokes.length > 0) later(sendRevokes(env, revokes));
  try {
    await deletePageSources(env.DB, row.id);
  } catch (err) {
    console.error("data source cleanup failed on delete", { id: row.id, err });
  }
  // Its aired.db rows, rules and datasets (lib/db-store.ts prunePageDb catches a failure).
  try {
    await deletePageDb(env.DB, row.id);
  } catch (err) {
    console.error("page db cleanup failed on delete", { id: row.id, err });
  }
  // Open tabs let go of the room.
  await pushToRoom(env, row.id, { t: "gate" });
  // Its pins and "Has form" marker. Housekeeping catches a failure here too.
  try {
    await deletePageLibraryData(env.DB, row.id);
  } catch (err) {
    console.error("library data cleanup failed on delete", { id: row.id, err });
  }
  // Its comments. Housekeeping catches a failure here too (lib/comments-store.ts pruneComments).
  try {
    await deletePageComments(env.DB, row.id);
  } catch (err) {
    console.error("comment cleanup failed on delete", { id: row.id, err });
  }
  return { contentRemoved };
}

/**
 * What a page that is no longer live may still have where the viewer reads
 * it: the KV record or the HTML in R2 (a delete whose content removal
 * failed, or an expired page the sweep hasn't reached).
 */
export async function pageLeftovers(env: PageEnv, id: string): Promise<boolean> {
  const [kv, html] = await Promise.all([env.PAGES_KV.get(kvKeys.page(id)), env.PAGES_BUCKET.head(`pages/${id}/index.html`)]);
  return kv !== null || html !== null;
}

/** Remove a gone page's HTML, KV record and screenshots. Throws if the HTML or record couldn't be removed. */
export async function removeLeftovers(env: PageEnv, id: string): Promise<void> {
  await removeContent(env, id);
  try {
    await deletePageGallery(env.DB, id);
  } catch (err) {
    console.error("gallery cleanup failed on leftover removal", { id, err });
  }
  try {
    await forgetShots(env, id);
  } catch (err) {
    console.error("screenshot cleanup failed on leftover removal", { id, err });
  }
}

/**
 * Rebuild a live page's KV record from its row (after a claim or a
 * release), keeping the view count and PIN the record has now. Built from
 * the row, not from a KV read, so a stale read can't put an old title or
 * token back. Never throws.
 */
export async function refreshCache(kv: KVNamespace, row: PageRow, now = Date.now()): Promise<void> {
  try {
    if (!isLive(row, now) || (row.expiresAt !== null && row.expiresAt - now < 60_000)) return;
    const raw = await kv.get(kvKeys.page(row.id));
    const current = raw === null ? null : parseMetadata(raw);
    await kv.put(kvKeys.page(row.id), serializeMetadata(cacheRecord(row, current)), kvOptions(row.expiresAt, now));
  } catch (err) {
    console.error("page record refresh failed", { id: row.id, err });
  }
}

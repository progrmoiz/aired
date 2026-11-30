/**
 * Where a multi-file site's files live in R2, and how a new set replaces the
 * old one in one step.
 *
 *   pages/<id>/index.html            the entry page, as for any page
 *   pages/<id>/site/<set>/<path>     every file of the site (index.html too)
 *   pages/<id>/site/<set>.json       the set's file list, for the owner
 *
 * The entry page's R2 object carries `site: <set>` in its custom metadata.
 * That one object is what makes a page a site and says which set is live,
 * so publishing a new set is: write every file under a new set id, then
 * write index.html with the new pointer (lib/page-write.ts, the same write
 * any update does). Until that write, viewers get the old set; after it,
 * the new one, never a mix. The old set is deleted afterwards.
 *
 * Keeping the entry page where every page keeps its HTML means everything
 * that reads a page (link previews, thumbnails, exports, the source view,
 * history, the expired-page sweep) keeps working on a site's index.html.
 * History keeps the previous index.html only, not the previous file sets.
 *
 * No imports beyond types, so tests run it against a fake bucket.
 */

/** The custom-metadata key on pages/<id>/index.html naming the live set. */
export const SITE_META = "site";

const SET_ID = /^[0-9a-f]{24}$/;

export const siteFileKey = (id: string, set: string, path: string) => `pages/${id}/site/${set}/${path}`;
export const siteListKey = (id: string, set: string) => `pages/${id}/site/${set}.json`;
const sitePrefix = (id: string) => `pages/${id}/site/`;

/** A new set id: 24 hex characters. */
export function newSetId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The live set of a page from its index.html object, or null when the page is a single file. */
export function setOf(obj: { customMetadata?: Record<string, string> } | null): string | null {
  const set = obj?.customMetadata?.[SITE_META];
  return typeof set === "string" && SET_ID.test(set) ? set : null;
}

/** The R2 put options for a page's index.html: its type, and the site pointer when it's a site. */
export function entryPutOptions(site: { set: string } | null): R2PutOptions {
  return {
    httpMetadata: { contentType: "text/html; charset=utf-8" },
    ...(site !== null ? { customMetadata: { [SITE_META]: site.set } } : {}),
  };
}

export type SiteListing = { files: Array<{ path: string; size: number; type: string }>; bytes: number; createdAt: number };

type Bucket = Pick<R2Bucket, "put" | "delete" | "list">;

/** Bytes in flight to R2 at once while a set is written. */
const IN_FLIGHT_BYTES = 12 * 1024 * 1024;
const IN_FLIGHT_FILES = 8;

/**
 * Writes a set's files as they come, a few at once and never more than
 * IN_FLIGHT_BYTES held for writing, then its file list. `abort` deletes
 * whatever was written.
 */
export class SetWriter {
  private pending = new Set<Promise<void>>();
  private inFlight = 0;
  private error: unknown = null;
  private written: string[] = [];
  readonly listing: SiteListing["files"] = [];
  bytes = 0;

  private bucket: Bucket;
  private id: string;
  readonly set: string;

  constructor(bucket: Bucket, id: string, set: string) {
    this.bucket = bucket;
    this.id = id;
    this.set = set;
  }

  async add(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    if (this.error !== null) throw this.error;
    while (this.pending.size > 0 && (this.inFlight + bytes.byteLength > IN_FLIGHT_BYTES || this.pending.size >= IN_FLIGHT_FILES)) {
      await Promise.race(this.pending);
      if (this.error !== null) throw this.error;
    }
    const key = siteFileKey(this.id, this.set, path);
    this.written.push(key);
    this.listing.push({ path, size: bytes.byteLength, type: contentType });
    this.bytes += bytes.byteLength;
    this.inFlight += bytes.byteLength;
    const job: Promise<void> = this.bucket
      .put(key, bytes, { httpMetadata: { contentType } })
      .then(() => undefined)
      .catch((err: unknown) => {
        this.error ??= err;
      })
      .finally(() => {
        this.inFlight -= bytes.byteLength;
        this.pending.delete(job);
      });
    this.pending.add(job);
  }

  /** Waits for every file, then writes the file list. Throws the first failed write. */
  async finish(now: number): Promise<SiteListing> {
    await Promise.all(this.pending);
    if (this.error !== null) throw this.error;
    const listing: SiteListing = { files: [...this.listing].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), bytes: this.bytes, createdAt: now };
    const key = siteListKey(this.id, this.set);
    this.written.push(key);
    await this.bucket.put(key, JSON.stringify(listing), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
    return listing;
  }

  /** Deletes everything this writer wrote. Never throws. */
  async abort(): Promise<void> {
    await Promise.allSettled(this.pending);
    await deleteKeys(this.bucket, this.written).catch(() => {});
  }
}

async function deleteKeys(bucket: Pick<R2Bucket, "delete">, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

/** At most this many list pages per cleanup: 20,000 keys, far past any plan. */
const MAX_LIST_PAGES = 20;

/** How old a set that isn't live must be before the sweep takes it: longer than any upload runs. */
export const STALE_SET_MS = 15 * 60 * 1000;

/** Deletes one set's files and list. Throws on an R2 error. */
export async function dropSet(bucket: Bucket, id: string, set: string): Promise<number> {
  if (!SET_ID.test(set)) return 0;
  let cursor: string | undefined;
  let dropped = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await bucket.list({ prefix: `${sitePrefix(id)}${set}/`, limit: 1000, ...(cursor !== undefined ? { cursor } : {}) });
    const keys = res.objects.map((o) => o.key);
    if (keys.length > 0) await deleteKeys(bucket, keys);
    dropped += keys.length;
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  await bucket.delete(siteListKey(id, set));
  return dropped;
}

/**
 * Deletes every file set of a page except `keep` (null: all of them), or
 * with `before`, only files uploaded before then (so a set another upload
 * is still writing survives). Returns how many keys went. Throws on an R2 error.
 */
export async function dropSets(bucket: Bucket, id: string, keep: string | null, before: number | null = null): Promise<number> {
  const prefix = sitePrefix(id);
  const keepDir = keep === null ? null : `${prefix}${keep}/`;
  const keepList = keep === null ? null : siteListKey(id, keep);
  let cursor: string | undefined;
  let dropped = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await bucket.list({ prefix, limit: 1000, ...(cursor !== undefined ? { cursor } : {}) });
    const doomed = res.objects
      .filter((o) => before === null || o.uploaded.getTime() < before)
      .map((o) => o.key)
      .filter((k) => !(keepDir !== null && k.startsWith(keepDir)) && k !== keepList);
    if (doomed.length > 0) await deleteKeys(bucket, doomed);
    dropped += doomed.length;
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  return dropped;
}

/** A page's live file list, or null when it isn't a site (or the list can't be read). */
export async function readListing(bucket: Pick<R2Bucket, "head" | "get">, id: string): Promise<{ set: string; listing: SiteListing } | null> {
  const set = setOf(await bucket.head(`pages/${id}/index.html`));
  if (set === null) return null;
  const obj = await bucket.get(siteListKey(id, set));
  if (obj === null) return null;
  try {
    const listing = JSON.parse(await obj.text()) as SiteListing;
    return Array.isArray(listing.files) ? { set, listing } : null;
  } catch {
    return null;
  }
}

/**
 * A copy of a page's live set under another page id (a duplicate), as a new
 * set: each file is read and written again (R2 has no copy in Workers).
 * Returns the new set id; on failure deletes what it wrote and throws.
 */
export async function copySet(bucket: Pick<R2Bucket, "get" | "put" | "delete" | "list">, fromId: string, fromSet: string, toId: string, now: number): Promise<string> {
  const listObj = await bucket.get(siteListKey(fromId, fromSet));
  if (listObj === null) throw new Error("site file list missing");
  const listing = JSON.parse(await listObj.text()) as SiteListing;
  const writer = new SetWriter(bucket, toId, newSetId());
  try {
    for (const f of listing.files) {
      const obj = await bucket.get(siteFileKey(fromId, fromSet, f.path));
      if (obj === null) throw new Error(`site file missing: ${f.path}`);
      await writer.add(f.path, new Uint8Array(await obj.arrayBuffer()), f.type);
    }
    await writer.finish(now);
    return writer.set;
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

/** A site's files for the renderer (link previews, PDFs, images, check_page): read straight from R2. */
export type SiteFiles = { get(path: string): Promise<{ body: Uint8Array; type: string } | null> };

/** The live site's files, or null when the page is a single file. */
export async function siteFilesFor(bucket: Pick<R2Bucket, "head" | "get">, id: string, typeOf: (path: string) => string): Promise<SiteFiles | null> {
  const set = setOf(await bucket.head(`pages/${id}/index.html`));
  if (set === null) return null;
  return {
    async get(path) {
      const obj = await bucket.get(siteFileKey(id, set, path));
      return obj === null ? null : { body: new Uint8Array(await obj.arrayBuffer()), type: typeOf(path) };
    },
  };
}

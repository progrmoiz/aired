import { lockedGateMaterial } from "../lib/room-lock.ts";
import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { parseBody, parseMetadata, publishBody, verifyToken } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements, planLimitError, teamPlanEnabled, type Entitlements } from "../lib/entitlements.ts";
import { DOC_JSON_MAX_BYTES, DOC_LIMITS } from "../lib/doc-limits.ts";
import { cleanFileName, docFileKey, docViewerHtml, estimatePages, looksLikePdf, titleFromFileName, verifyFileGrant, PDFJS_BASE } from "../lib/documents.ts";
import { deleteDocFile, getDocFile, putDocFile } from "../lib/docs-store.ts";
import { createFromPublish, invalidInput, invalidToken, noCredential, pageFor, replaceContent, sentUpdateToken, type PreparedContent } from "../lib/pages-service.ts";
import { deletePage, loadPage, setPageOptions } from "../lib/page-write.ts";
import { authorizePageWrite } from "../lib/claim-decision.ts";
import { publishRateLimit, rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { roomRulesFor, roomStillOpens } from "./rooms.ts";
import { ownRoom, setRoomOnly, storedItems, updateRoom } from "../lib/rooms-store.ts";
import { ROOM_ID } from "../lib/rooms.ts";

/**
 * PDF documents (lib/documents.ts says what a document is).
 *
 *   POST /api/documents        a PDF becomes a new page (signed in)
 *   PUT  /api/documents/:id    a new file for a document (owner or update token)
 *   GET  /p/:id/doc.pdf?t=     the file, for the viewer (and ?dl=1 to save it)
 *   GET  /vendor/pdfjs/...     pdf.js, from the site's assets, readable by
 *                              sandboxed pages (they have an opaque origin)
 *
 * The upload takes the PDF as the raw body (Content-Type: application/pdf,
 * settings in the query: title, project, ttl, permanent, reads,
 * allow_download, name), as multipart/form-data (a `file` part plus the same
 * fields, and pin), or as JSON with `pdf_base64` (the MCP; capped at
 * DOC_JSON_MAX_BYTES). Every other page setting is PATCH /api/pages/:id, and
 * deleting is DELETE /api/pages/:id, as for any page.
 */

type Ctx = Context<AppBindings>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FIELDS = ["title", "project", "ttl", "permanent", "reads", "allow_download", "name", "pin", "message", "room"] as const;
/** Never read from the query string, which ends up in logs. */
const SECRET_FIELDS = new Set<string>(["pin"]);

type Upload = { bytes: Uint8Array; name: string; fields: Partial<Record<(typeof FIELDS)[number], unknown>> };

function decodeBase64(s: string): Uint8Array | null {
  const clean = s.replace(/^data:application\/pdf;base64,/i, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** The PDF and its settings from any of the three body shapes, or the error to answer. */
async function readUpload(c: Ctx): Promise<Upload | Response> {
  const type = (c.req.header("Content-Type") ?? "").toLowerCase();
  if (type.startsWith("application/pdf") || type.startsWith("application/octet-stream")) {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const q = new URL(c.req.url).searchParams;
    const fields: Upload["fields"] = {};
    // No PIN in the query: query strings end up in logs.
    for (const k of FIELDS) if (!SECRET_FIELDS.has(k) && q.has(k)) fields[k] = q.get(k)!;
    return { bytes, name: cleanFileName(q.get("name") ?? ""), fields };
  }
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch (err) {
      if (err instanceof Error && err.name === "BodyLimitError") throw err;
      return apiError(c, 400, "invalid_input", "The form couldn't be read. Send the PDF as a `file` part.");
    }
    const file = form.get("file");
    if (file === null || typeof file === "string") return apiError(c, 400, "invalid_input", "Send the PDF as a `file` part.", { field: "file" });
    const fields: Upload["fields"] = {};
    for (const k of FIELDS) {
      const v = form.get(k);
      if (typeof v === "string") fields[k] = v;
    }
    const blob = file as unknown as { arrayBuffer(): Promise<ArrayBuffer>; name?: string };
    return { bytes: new Uint8Array(await blob.arrayBuffer()), name: cleanFileName(typeof fields.name === "string" ? fields.name : blob.name ?? ""), fields };
  }
  if (type.startsWith("application/json")) {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      if (err instanceof Error && err.name === "BodyLimitError") throw err;
      return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return invalidInput(c, "Request body must be a JSON object", null);
    const b = body as Record<string, unknown>;
    if (typeof b.pdf_base64 !== "string" || b.pdf_base64 === "") return invalidInput(c, "Send the PDF as pdf_base64 (or upload it as multipart/form-data with a `file` part).", "pdf_base64");
    if (b.pdf_base64.length > Math.ceil((DOC_JSON_MAX_BYTES * 4) / 3) + 64) {
      return apiError(c, 413, "payload_too_large", `A PDF sent as base64 can be at most ${DOC_JSON_MAX_BYTES / 1024 / 1024} MB. Upload a bigger one as multipart/form-data (aired publish file.pdf does).`);
    }
    const bytes = decodeBase64(b.pdf_base64);
    if (bytes === null) return invalidInput(c, "pdf_base64 isn't valid base64.", "pdf_base64");
    const fields: Upload["fields"] = {};
    for (const k of FIELDS) if (b[k] !== undefined) fields[k] = b[k];
    return { bytes, name: cleanFileName(typeof b.file_name === "string" ? b.file_name : typeof b.name === "string" ? b.name : ""), fields };
  }
  return apiError(c, 415, "unsupported_media_type", "Send the PDF as application/pdf, multipart/form-data (a `file` part) or JSON with pdf_base64.");
}

/** A form or query value as the type the publish schema wants: numbers and booleans from strings. */
function typed(v: unknown, kind: "number" | "boolean" | "string"): unknown {
  if (v === undefined || v === null || v === "") return undefined;
  if (kind === "string") return typeof v === "string" ? v : undefined;
  if (kind === "number") {
    if (typeof v === "number") return v;
    return typeof v === "string" && /^\d{1,12}$/.test(v.trim()) ? Number(v.trim()) : v;
  }
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return v;
}

/**
 * The file checked against the caller's plan: a PDF (by its first bytes),
 * within the size and page limits. Pages are an estimate (lib/documents.ts):
 * only a count the scan is sure of can refuse an upload. Free callers whose
 * file would fit Pro get the 402 upgrade answer.
 */
async function checkFile(c: Ctx, upload: Upload, userId: number): Promise<{ pages: number | null; maxPages: number } | Response> {
  const ent = await getEntitlements(c.env, userId);
  const limits = ent.docs;
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  if (upload.bytes.length === 0) return invalidInput(c, "The file is empty.", "file");
  if (upload.bytes.length > limits.maxBytes) {
    if (ent.plan === "free" && upload.bytes.length <= DOC_LIMITS.pro.maxBytes) {
      return c.json({ ...planLimitError("document_size", siteOrigin(c.env), "documents"), error: `This PDF is over the free plan's ${mb(limits.maxBytes)}. Pro takes up to ${mb(DOC_LIMITS.pro.maxBytes)}.` }, 402);
    }
    return apiError(c, 413, "payload_too_large", `This PDF is over ${mb(limits.maxBytes)}, the most a document can be.`);
  }
  if (!looksLikePdf(upload.bytes)) return apiError(c, 422, "not_a_pdf", "That file isn't a PDF. Export it as PDF first (PowerPoint, Keynote and Google Slides all can).", { field: "file" });
  const pages = estimatePages(upload.bytes);
  if (pages !== null && pages > limits.maxPages) {
    if (ent.plan === "free" && pages <= DOC_LIMITS.pro.maxPages) {
      return c.json({ ...planLimitError("document_pages", siteOrigin(c.env), "documents"), error: `This PDF has about ${pages} pages; the free plan shows up to ${limits.maxPages}. Pro shows up to ${DOC_LIMITS.pro.maxPages}.` }, 402);
    }
    return apiError(c, 422, "too_many_pages", `This PDF has about ${pages} pages; a document can have at most ${limits.maxPages}.`);
  }
  return { pages, maxPages: limits.maxPages };
}

async function storeFile(c: Ctx, id: string, ownerId: number, upload: Upload, pages: number | null): Promise<void> {
  await c.env.PAGES_BUCKET.put(docFileKey(id), upload.bytes, {
    httpMetadata: { contentType: "application/pdf" },
    customMetadata: { name: upload.name },
  });
  await putDocFile(c.env.DB, { pageId: id, ownerId, bytes: upload.bytes.length, pages, name: upload.name }, Date.now());
}

const docFields = (upload: Upload, pages: number | null) => ({ kind: "pdf", bytes: upload.bytes.length, pages, file_name: upload.name });

/**
 * Before reading a body: its declared size against the caller's plan (with
 * room for a multipart wrapper, or base64 in JSON), so a big upload is
 * refused without being read. Null when it may go on; a body sent without
 * Content-Length is still capped by the route's body limit and checked after.
 */
function declaredTooBig(c: Ctx, ent: Entitlements): Response | null {
  const declared = Number(c.req.header("Content-Length") ?? "");
  if (!Number.isFinite(declared) || declared <= 0) return null;
  const json = (c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json");
  const allowed = (bytes: number) => (json ? Math.ceil((Math.min(bytes, DOC_JSON_MAX_BYTES) * 4) / 3) : bytes) + 1024 * 1024;
  if (declared <= allowed(ent.docs.maxBytes)) return null;
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  if (ent.plan === "free" && declared <= allowed(DOC_LIMITS.pro.maxBytes)) {
    return c.json({ ...planLimitError("document_size", siteOrigin(c.env), "documents"), error: `This PDF is over the free plan's ${mb(ent.docs.maxBytes)}. Pro takes up to ${mb(DOC_LIMITS.pro.maxBytes)}.` }, 402);
  }
  return apiError(c, 413, "payload_too_large", `This upload is over ${mb(ent.docs.maxBytes)}${json ? ` (base64 in JSON: ${mb(DOC_JSON_MAX_BYTES)})` : ""}, the most a document can be.`);
}

// --- The owner's API ---------------------------------------------------------------

export const documentsApi = new Hono<AppBindings>();

// POST /api/documents — a PDF becomes a page.
documentsApi.post("/documents", publishRateLimit, async (c) => {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "sign_in_required", "Sign in to upload documents: they live in your account (aired login, an API key, or the dashboard).");
  const tooBig = declaredTooBig(c, await getEntitlements(c.env, user.id));
  if (tooBig !== null) return tooBig;
  const upload = await readUpload(c);
  if (upload instanceof Response) return upload;
  const checked = await checkFile(c, upload, user.id);
  if (checked instanceof Response) return checked;

  const f = upload.fields;
  const title = typeof f.title === "string" && f.title.trim() !== "" ? f.title : titleFromFileName(upload.name);
  const html = docViewerHtml({ title: title.slice(0, 200) });
  const parsed = parseBody(publishBody, {
    html,
    title,
    pin: typed(f.pin, "string"),
    ttl: typed(f.ttl, "number"),
    reads: typed(f.reads, "number"),
    permanent: typed(f.permanent, "boolean"),
    project: typed(f.project, "string"),
    message: typed(f.message, "string"),
  });
  if (!parsed.ok) return invalidInput(c, parsed.error, parsed.field);
  const download = typed(f.allow_download, "boolean");
  if (download !== undefined && typeof download !== "boolean") return invalidInput(c, "allow_download must be true or false", "allow_download");
  // Straight into one of your rooms: checked before anything is stored.
  const roomId = typeof f.room === "string" && f.room !== "" ? f.room : null;
  let room = null;
  if (roomId !== null) {
    room = ROOM_ID.test(roomId) ? await ownRoom(c.env.DB, roomId, user.id) : null;
    if (room === null) return apiError(c, 404, "not_found", "Room not found", { field: "room" });
    const ent0 = await getEntitlements(c.env, user.id);
    if ((await storedItems(c.env.DB, roomId)).length >= ent0.rooms.items) {
      if (ent0.plan === "pro") return apiError(c, 409, "limit_reached", `That room holds ${ent0.rooms.items} items already.`, { limit: ent0.rooms.items });
      return c.json({ ...planLimitError("room_items", siteOrigin(c.env), "rooms"), error: `Free rooms hold ${ent0.rooms.items} items. Pro rooms hold up to 200.` }, 402);
    }
  }

  const ent = await getEntitlements(c.env, user.id);
  const prepared: PreparedContent = { content: { html, title, kind: "page", sidecar: null }, html, title: title.slice(0, 200), ent };
  const created = await createFromPublish(c, parsed.data, prepared, "api_documents");
  if (created.status !== 200) return created;
  const out = (await created.json()) as Record<string, unknown>;
  const id = String(out.id);
  try {
    await storeFile(c, id, user.id, upload, checked.pages);
    if (download === true) {
      const page = await loadPage(c.env, id);
      if (page !== null) await setPageOptions(c.env, page, { allowPdf: true }, Date.now());
    }
    if (room !== null) {
      // Into the room, and (a room that isn't public) locked to it: its own link opens for nobody else.
      const now = Date.now();
      await updateRoom(c.env.DB, room.id, user.id, { items: [...(await storedItems(c.env.DB, room.id)), id] }, now);
      if (room.access !== "public") await setRoomOnly(c.env.DB, user.id, [id], true, now);
    }
  } catch (err) {
    console.error({ event: "document_store_failed", id, error: String(err) });
    // No half-made document: the page goes again.
    const page = await loadPage(c.env, id).catch(() => null);
    if (page !== null) await deletePage(c.env, page, (w) => c.executionCtx.waitUntil(w)).catch(() => {});
    await Promise.all([c.env.PAGES_BUCKET.delete(docFileKey(id)).catch(() => {}), deleteDocFile(c.env.DB, id).catch(() => {})]);
    return apiError(c, 503, "storage_unavailable", "Could not store the PDF. Try again.");
  }
  return c.json({ ...out, ...docFields(upload, checked.pages), allow_download: download === true, ...(room !== null ? { room: room.id, room_only: room.access !== "public" } : {}) }, 201);
});

// PUT /api/documents/:id — a new file for a document, keeping its link and settings.
// Who may write is decided from the headers alone (the signed-in owner, or the
// update token in X-Update-Token or Authorization: Bearer), and the declared
// size checked against the plan, before a byte of the body is read.
documentsApi.put("/documents/:id", rateLimit(TIERS.page_update), async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const page = await pageFor(c, id, "documents_put");
  if (page instanceof Response) return page;
  const token = sentUpdateToken(c);
  const auth = await authorizePageWrite({
    ownerId: page.row.ownerId,
    tokenHash: page.row.tokenHash,
    token,
    userId: c.get("user")?.id ?? null,
    allowSession: true,
    matches: (hash) => verifyToken(token as string, hash),
  });
  if (!auth.ok) return auth.reason === "bad_token" ? invalidToken(c) : noCredential(c);
  if (page.row.ownerId === null) return apiError(c, 409, "not_a_document", "This page isn't a document.");
  const doc = await getDocFile(c.env.DB, id).catch(() => null);
  if (doc === null) return apiError(c, 409, "not_a_document", "This page isn't a document. Upload a PDF with POST /api/documents, or update the page's HTML with PUT /api/pages/:id.");
  const ent = await getEntitlements(c.env, page.row.ownerId);
  const tooBig = declaredTooBig(c, ent);
  if (tooBig !== null) return tooBig;
  const upload = await readUpload(c);
  if (upload instanceof Response) return upload;
  const checked = await checkFile(c, upload, page.row.ownerId);
  if (checked instanceof Response) return checked;

  const title = typeof upload.fields.title === "string" && upload.fields.title.trim() !== "" ? upload.fields.title.slice(0, 200) : (page.row.title ?? titleFromFileName(upload.name));
  const html = docViewerHtml({ title });
  try {
    await storeFile(c, id, doc.ownerId, upload, checked.pages);
  } catch (err) {
    console.error({ event: "document_replace_failed", id, error: String(err) });
    return apiError(c, 503, "storage_unavailable", "Could not store the PDF. Try again.");
  }
  const prepared: PreparedContent = { content: { html, title, kind: "page", sidecar: null }, html, title, ent };
  const res = await replaceContent(c, page, prepared, { token: auth.viaToken ? token : null, message: typeof upload.fields.message === "string" ? upload.fields.message : undefined, route: "api_documents_put" });
  if (res.status !== 200) return res;
  return c.json({ ...((await res.json()) as Record<string, unknown>), ...docFields(upload, checked.pages) });
});

// --- The file and pdf.js --------------------------------------------------------------

export const documentsSite = new Hono<AppBindings>();

const fileProblem = (status: 403 | 404 | 410 | 503, text: string) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" } });

// GET /p/:id/doc.pdf?t=<grant>[&dl=1] — the file behind a document.
documentsSite.get("/p/:id/doc.pdf", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id) || !usableSecret(c.env.SESSION_SECRET)) return fileProblem(404, "Not found");
  const q = new URL(c.req.url).searchParams;
  const now = Date.now();
  const grant = await verifyFileGrant(c.env.SESSION_SECRET, id, q.get("t"), Math.floor(now / 1000));
  if (!grant.ok) return fileProblem(403, grant.reason === "expired" ? "This link has expired. Reload the page." : "This link isn't valid.");
  const wantsDownload = q.get("dl") === "1";
  if (wantsDownload && !grant.download) return fileProblem(403, "Downloads are off for this document.");
  // A view-only link is for the viewer's fetch, never a page of its own: the
  // browser opening it (a pasted link, a new tab) is refused. Downloads off is
  // a deterrent, not a lock: the viewer has to receive the bytes to draw them.
  if (!wantsDownload) {
    const mode = c.req.header("Sec-Fetch-Mode");
    const dest = c.req.header("Sec-Fetch-Dest");
    if (mode === "navigate" || (dest !== undefined && dest !== "empty")) return fileProblem(403, "This link only works inside the document's page.");
  }

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || (meta.expiresAt !== null && Date.parse(meta.expiresAt) <= now)) return fileProblem(410, "This document is gone.");
  let doc;
  try {
    // The gate as it is now: a PIN or list change since the page was served ends the link.
    const entries = meta.access === "people" ? await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)) : [];
    if ((await pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(meta.pin, meta.access, entries, leadGated(meta))))) !== grant.gate) return fileProblem(403, "This document's access changed. Reload the page.");
    doc = await getDocFile(c.env.DB, id, now);
    // Rooms: a link handed out through a room works only while that room still
    // holds the page with the same rule; a page locked to rooms gives nothing
    // to a link from its plain address; a room with downloads off wins there too.
    const rules = await roomRulesFor(c, id);
    if (grant.via.kind === "room" && !(await roomStillOpens(c, grant.via.roomId, id, grant.via.roomGate, wantsDownload))) return fileProblem(403, wantsDownload ? "Downloads are off in this room." : "This room link has changed. Reload the room.");
    if (grant.via.kind === "page" && rules.roomOnly) return fileProblem(403, "This document opens in its data room.");
    if (wantsDownload && grant.via.kind === "page" && rules.noDownload) return fileProblem(403, "Downloads are off for this document.");
  } catch (err) {
    console.error({ event: "document_file_check_failed", id, error: String(err) });
    return fileProblem(503, "Try again in a moment.");
  }
  if (doc === null) return fileProblem(410, "This document is gone.");
  const obj = await c.env.PAGES_BUCKET.get(docFileKey(id));
  if (obj === null) return fileProblem(410, "This document is gone.");

  const headers = new Headers();
  headers.set("Content-Type", "application/pdf");
  // Always an attachment, so the browser's own PDF reader never shows it: a
  // download under its name, a view-only fetch with none (navigations are refused above anyway).
  const name = (doc.name || "document.pdf").replace(/[^A-Za-z0-9 ._-]/g, "_");
  headers.set("Content-Disposition", wantsDownload ? `attachment; filename="${name}"` : "attachment");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("Cache-Control", "private, no-store");
  // The viewer runs in an opaque origin: the signed link is the credential, never a cookie.
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  if (typeof obj.size === "number") headers.set("Content-Length", String(obj.size));
  return new Response(obj.body as ReadableStream, { status: 200, headers });
});

const VENDOR_PATH = new RegExp(`^${PDFJS_BASE.replace(/\./g, "\\.")}/(?:[A-Za-z0-9_-]+/)?[A-Za-z0-9_.-]{1,80}$`);
const VENDOR_TYPES: Record<string, string> = {
  mjs: "text/javascript; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  wasm: "application/wasm",
  bcmap: "application/octet-stream",
  pfb: "application/octet-stream",
  ttf: "font/ttf",
  icc: "application/vnd.iccprofile",
};

/** pdf.js, from the static assets, with the CORS header module scripts from a sandboxed page need. */
documentsSite.get("/vendor/pdfjs/*", async (c) => {
  const path = new URL(c.req.url).pathname;
  const ext = path.slice(path.lastIndexOf(".") + 1);
  if (!VENDOR_PATH.test(path) || path.includes("..") || !(ext in VENDOR_TYPES) || !c.env.ASSETS) return c.text("Not found", 404);
  const res = await c.env.ASSETS.fetch(new Request(new URL(path, c.req.url).toString()));
  if (!res.ok) return c.text("Not found", 404);
  const headers = new Headers();
  headers.set("Content-Type", VENDOR_TYPES[ext]!);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  // Versioned path: never changes.
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return new Response(res.body, { status: 200, headers });
});

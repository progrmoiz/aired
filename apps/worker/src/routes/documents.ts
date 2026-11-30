import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { parseBody, parseMetadata, publishBody, verifyToken } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { DOC_JSON_MAX_BYTES, DOC_LIMITS } from "../lib/doc-limits.ts";
import { cleanFileName, docFileKey, docViewerHtml, estimatePages, looksLikePdf, titleFromFileName, verifyFileGrant, PDFJS_BASE } from "../lib/documents.ts";
import { deleteDocFile, getDocFile, putDocFile } from "../lib/docs-store.ts";
import { createFromPublish, invalidInput, invalidToken, noCredential, pageFor, replaceContent, sentUpdateToken, type PreparedContent } from "../lib/pages-service.ts";
import { deletePage, loadPage, setPageOptions } from "../lib/page-write.ts";
import { authorizePageWrite } from "../lib/claim-decision.ts";
import { publishRateLimit, rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";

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
const FIELDS = ["title", "project", "ttl", "permanent", "reads", "allow_download", "name", "pin", "message", "update_token"] as const;
/** Never read from the query string, which ends up in logs. */
const SECRET_FIELDS = new Set<string>(["pin", "update_token"]);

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

// --- The owner's API ---------------------------------------------------------------

export const documentsApi = new Hono<AppBindings>();

// POST /api/documents — a PDF becomes a page.
documentsApi.post("/documents", publishRateLimit, async (c) => {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "sign_in_required", "Sign in to upload documents: they live in your account (aired login, an API key, or the dashboard).");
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
  } catch (err) {
    console.error({ event: "document_store_failed", id, error: String(err) });
    // No half-made document: the page goes again.
    const page = await loadPage(c.env, id).catch(() => null);
    if (page !== null) await deletePage(c.env, page, (w) => c.executionCtx.waitUntil(w)).catch(() => {});
    await Promise.all([c.env.PAGES_BUCKET.delete(docFileKey(id)).catch(() => {}), deleteDocFile(c.env.DB, id).catch(() => {})]);
    return apiError(c, 503, "storage_unavailable", "Could not store the PDF. Try again.");
  }
  return c.json({ ...out, ...docFields(upload, checked.pages), allow_download: download === true }, 201);
});

// PUT /api/documents/:id — a new file for a document, keeping its link and settings.
documentsApi.put("/documents/:id", rateLimit(TIERS.page_update), async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const upload = await readUpload(c);
  if (upload instanceof Response) return upload;
  const page = await pageFor(c, id, "documents_put");
  if (page instanceof Response) return page;
  const token = sentUpdateToken(c, upload.fields.update_token);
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
  const ent = await getEntitlements(c.env, page.row.ownerId);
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

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || (meta.expiresAt !== null && Date.parse(meta.expiresAt) <= now)) return fileProblem(410, "This document is gone.");
  let doc;
  try {
    // The gate as it is now: a PIN or list change since the page was served ends the link.
    const entries = meta.access === "people" ? await getAccessEntries(c.env.DB, id) : [];
    if ((await pageGate(c.env.SESSION_SECRET, id, gateMaterial(meta.pin, meta.access, entries))) !== grant.gate) return fileProblem(403, "This document's access changed. Reload the page.");
    doc = await getDocFile(c.env.DB, id, now);
  } catch (err) {
    console.error({ event: "document_file_check_failed", id, error: String(err) });
    return fileProblem(503, "Try again in a moment.");
  }
  if (doc === null) return fileProblem(410, "This document is gone.");
  const obj = await c.env.PAGES_BUCKET.get(docFileKey(id));
  if (obj === null) return fileProblem(410, "This document is gone.");

  const headers = new Headers();
  headers.set("Content-Type", "application/pdf");
  // Never shown inline by the browser's own PDF reader: saved, or read by pdf.js through fetch.
  const name = (doc.name || "document.pdf").replace(/[^A-Za-z0-9 ._-]/g, "_");
  headers.set("Content-Disposition", `attachment; filename="${name}"`);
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

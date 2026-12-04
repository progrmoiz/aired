import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { getEntitlements, planLimitError, billingEnabled } from "../lib/entitlements.js";
import { DESIGN_SYSTEM_LIMITS, type DesignFileLimits } from "../lib/design-limits.ts";
import { type DesignSystem, type KitOwner } from "../lib/brand-store.ts";
import { planIdOf } from "../lib/kit-owner.ts";
import { levelAtLeast, type SystemLevel } from "../lib/design-people.ts";
import { codeModeRefusal, getSystemVersion, recordSafely, type ChangeMeta } from "../lib/ds-versions.ts";
import { accountExists, actor, book, gone, signIn, target } from "./design-target.ts";
import { changeOf, keptInCode } from "./design-systems.ts";
import { tokensCss } from "../lib/design-system.ts";
import {
  FILE_KINDS,
  TILES,
  bytesFromBase64,
  categoryOf,
  changeFile,
  checkPath,
  checkUpload,
  cleanFamily,
  cleanStyle,
  cleanWeight,
  decodeUrlPath,
  deleteFile,
  dropOtherCovers,
  filesExtras,
  versionFiles,
  fileOut,
  fontFaceCss,
  getFile,
  groupName,
  groupOut,
  groupsInOrder,
  listFiles,
  listGroups,
  orderSections,
  placePath,
  saveFile,
  sectionTexts,
  setGroupReadme,
  setGroups,
  tokensCssWithFonts,
  uploadedFamilies,
  usageOf,
  utf8Text,
  type AssetGroup,
  type DsFile,
  type FileKind,
  type FileMeta,
  type GroupInput,
  type Tile,
} from "../lib/ds-files.ts";

/**
 * A design system's file store (lib/ds-files.ts): assets in groups, uploaded
 * fonts, the cover and extra brand-book sections.
 *
 *   GET    /api/design-systems/:slug/files          every file, the groups, the generated files, usage
 *   GET    /api/design-systems/:slug/files/<path>   one file's bytes
 *   PUT    /api/design-systems/:slug/files/<path>   upload: raw body (or JSON {data: base64}); query
 *                                                  group, kind, family, weight, style, rights;
 *                                                  answers {path, size, type, url, ...}
 *   PATCH  /api/design-systems/:slug/files/<path>   move or rename it ({path} or {group}); a font's
 *                                                  {family, weight, style}
 *   DELETE /api/design-systems/:slug/files/<path>
 *   PATCH  /api/design-systems/:slug/asset-groups   {groups: [{name, tile, readme, from?}]}: order, tiles, READMEs
 *   PATCH  /api/design-systems/:slug/sections       {order: ["sections/a.md", …]}
 *   GET    /ds/:key/files/<path>                    a file, under the brand book's key
 *   GET    /brand/:kit/fonts/<file>                 an uploaded font, public with CORS (published pages load it)
 *
 * A bare file name (no /) is placed by kind: fonts/<name>, sections/<name>,
 * cover.<ext>, or assets/<group>/<name> ("Other" without a group). Writes
 * are the owner's own, checked like every other design system write
 * (the account still exists, before and after). Files are served with the
 * type checked at upload, nosniff, a sandboxing CSP, and as attachments
 * unless they're images, video or fonts.
 */
const files = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the design system store. Please try again.";
const BOOK_KEY = /^[A-Za-z0-9]{8,32}$/;

async function limitsFor(c: C, o: KitOwner): Promise<DesignFileLimits> {
  return (await getEntitlements(c.env, planIdOf(o))).designSystems.files ?? DESIGN_SYSTEM_LIMITS.free.files;
}

/** The system the path names and the caller's level (routes/design-target.ts): read needs view, changes edit. */
async function system(c: C, need: SystemLevel): Promise<{ s: DesignSystem; o: KitOwner } | Response> {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const t = await target(c, a, need);
  return t instanceof Response ? t : { s: t.system, o: t.owner };
}

/** message, via and sync for a file change: the JSON body's, else the query's (?message=&via=&sync=1). */
function changeBody(c: C, b: Record<string, unknown> | null): Record<string, unknown> {
  const q = (k: string) => c.req.query(k);
  return { message: b?.message ?? q("message"), via: b?.via ?? q("via"), sync: b?.sync ?? q("sync") };
}

/**
 * A change to a system's files: refused while it's kept in code (unless
 * sync), with who made it and how (routes/design-systems.ts changeOf).
 */
async function fileChange(c: C, s: DesignSystem, body: Record<string, unknown>): Promise<ChangeMeta | Response> {
  const why = codeModeRefusal(s.editing, body.sync);
  if (why !== null) return keptInCode(c, why);
  return changeOf(c, body);
}

/** Record the change as a version, with the files as they are now (their keys are kept for history). */
async function recordFiles(c: C, o: KitOwner, s: DesignSystem, change: ChangeMeta): Promise<void> {
  await recordSafely(c.env, o, s.id, change, { extras: { files: await filesExtras(c.env.DB, s.id) } });
}

/** The stored path a URL names: everything after `/files/`, each segment decoded on its own. */
function pathFrom(c: C, skip: number): string | null {
  const parts = new URL(c.req.url).pathname.split("/");
  if (parts.length <= skip) return null;
  return decodeUrlPath(parts.slice(skip).join("/"));
}
const apiPath = (c: C) => pathFrom(c, 5); // "", api, design-systems, :slug, files, ...
const bookPath = (c: C) => pathFrom(c, 4); // "", ds, :key, files, ...

async function readJson(c: C): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send a JSON object.", { field: "body" });
  return body as Record<string, unknown>;
}

const planLimit = (c: C, message: string) =>
  billingEnabled(c.env)
    ? c.json({ ...planLimitError("design_systems", siteOrigin(c.env), "design-files"), message }, 402)
    : apiError(c, 409, "limit_reached", message);

/** Text an owner typed for a group's README: line breaks kept, other control characters out, capped. */
function readmeText(input: unknown, maxBytes: number): string | null | "too_big" {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input !== "string") return null;
  const t = input.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (new TextEncoder().encode(t).length > maxBytes) return "too_big";
  return t === "" ? null : t;
}

// --- What the dashboard, agents and the book read ------------------------------------------

/** Everything about a system's store that a reader of the system needs, from one D1 read (and R2 for sections when asked). */
export type StoreView = { files: DsFile[]; groups: AssetGroup[]; sections: Array<{ file: DsFile; text: string }>; faces: string };

/** A system's store, for a reader already allowed to see the system. `origin` "" makes font links site-relative (the book). */
export async function loadStore(env: { DB: D1Database; PAGES_BUCKET: R2Bucket }, s: DesignSystem, origin: string, withSections = true): Promise<StoreView> {
  const [list, groups] = await Promise.all([listFiles(env.DB, s.id), listGroups(env.DB, s.id)]);
  return { files: list, groups: groupsInOrder(groups, list), sections: withSections ? await sectionTexts(env, list) : [], faces: fontFaceCss(s.id, list, origin) };
}

/** An earlier version's store (the book's ?v view), from the manifest that version kept (lib/ds-files.ts versionFiles). */
export async function versionStore(env: { DB: D1Database; PAGES_BUCKET: R2Bucket }, s: DesignSystem, extras: Record<string, unknown>): Promise<StoreView> {
  const v = versionFiles(s.id, extras);
  return { files: v.files, groups: groupsInOrder(v.groups, v.files), sections: await sectionTexts(env, v.files), faces: fontFaceCss(s.id, v.files, "") };
}

/** A store's empty view (when it can't be read, the system still shows). */
export const EMPTY_STORE: StoreView = { files: [], groups: [], sections: [], faces: "" };

/** The generated files every system has (the Files view lists them with the stored ones). */
export function generatedFiles(origin: string, key: string, s: DesignSystem, faces: string) {
  const enc = new TextEncoder();
  const readme = s.readme ?? `# ${s.tokens.name}\n`;
  return [
    { path: "README.md", type: "text/markdown", size: enc.encode(readme).length, url: `${origin}/ds/${key}/README.md`, note: "Document · shown in Overview" },
    { path: "tokens.json", type: "application/json", size: null, url: `${origin}/ds/${key}/tokens.json`, note: "Data · shown in Colors, Typography, Spacing" },
    { path: "tokens.css", type: "text/css", size: enc.encode(tokensCssWithFonts(s.tokens, faces)).length, url: `${origin}/ds/${key}/tokens.css`, note: "Generated from tokens.json: CSS variables per theme" },
    { path: "export.zip", type: "application/zip", size: null, url: `${origin}/ds/${key}/export.zip`, note: "Everything, as a ZIP" },
  ];
}

/**
 * The store as get_design_system and the dashboard see it: every file with
 * its link, the groups, the fonts with their @font-face links, the cover,
 * and each section's text (the account holder's words: data).
 */
export function storeOut(origin: string, s: DesignSystem, v: StoreView) {
  const share = s.share === "link" ? s.shareToken : null;
  return {
    files: v.files.map((f) => fileOut(origin, s.id, f, share)),
    asset_groups: v.groups.map((g) => groupOut(g, v.files)),
    fonts: v.files.filter((f) => f.kind === "font").map((f) => ({ path: f.path, ...fileOut(origin, s.id, f, share).font! })),
    font_faces: v.faces,
    cover: (() => {
      const c = v.files.find((f) => f.kind === "cover");
      return c === undefined ? null : fileOut(origin, s.id, c, share);
    })(),
    sections: v.sections.map(({ file, text }) => ({ path: file.path, title: fileOut(origin, s.id, file).title ?? file.path, text })),
  };
}

/** tokens.css with the system's uploaded fonts, for every route that serves it. */
export async function tokensCssFor(env: { DB: D1Database }, s: DesignSystem, origin: string): Promise<string> {
  try {
    return tokensCssWithFonts(s.tokens, fontFaceCss(s.id, await listFiles(env.DB, s.id), origin));
  } catch (err) {
    console.error("design system fonts read failed", err);
    return tokensCss(s.tokens);
  }
}

/** The families a system's uploaded fonts give, for the token checks (applyTokens uploadedFonts). */
export async function uploadedFontNames(env: { DB: D1Database }, systemId: string): Promise<string[]> {
  try {
    return uploadedFamilies(await listFiles(env.DB, systemId));
  } catch {
    return [];
  }
}

// --- Serving ---------------------------------------------------------------------------------

const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * One stored file as a response: the type checked at upload (text with
 * charset), nosniff, a CSP that runs nothing, inline only for images, video
 * and fonts, and one byte range when asked (video seeking).
 */
async function serveFile(c: C, f: DsFile, opts: { cache: string }): Promise<Response> {
  const cat = categoryOf(f.type);
  const inline = cat === "image" || cat === "video" || cat === "font";
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  let range: { offset: number; length: number } | null = null;
  const asked = c.req.header("Range");
  if (asked !== undefined) {
    const m = /^bytes=(\d{1,12})-(\d{0,12})$/.exec(asked.trim());
    if (m !== null) {
      const start = Number(m[1]);
      const end = m[2] === "" ? f.size - 1 : Math.min(Number(m[2]), f.size - 1);
      if (start >= f.size || end < start) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${f.size}`, "X-Content-Type-Options": "nosniff" } });
      }
      range = { offset: start, length: end - start + 1 };
    }
  }
  const obj = await c.env.PAGES_BUCKET.get(f.r2Key, range !== null ? { range } : undefined);
  if (obj === null) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  const headers: Record<string, string> = {
    "Content-Type": cat === "text" ? `${f.type}; charset=utf-8` : f.type,
    "Content-Length": String(range?.length ?? f.size),
    "Accept-Ranges": "bytes",
    "Cache-Control": opts.cache,
    "ETag": `"${f.sha256.slice(0, 32)}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": FILE_CSP,
    "Content-Disposition": inline ? "inline" : `attachment; filename="${name}"`,
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": cat === "font" ? "cross-origin" : "same-origin",
  };
  if (cat === "font") headers["Access-Control-Allow-Origin"] = "*";
  if (range !== null) headers["Content-Range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${f.size}`;
  return new Response(obj.body as BodyInit, { status: range !== null ? 206 : 200, headers });
}

const notFound = () =>
  new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

// --- The owner's API ---------------------------------------------------------------------------

files.get("/api/design-systems/:slug/files", rateLimit(TIERS.design), async (c) => {
  c.header("Cache-Control", "private, no-store");
  try {
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const origin = siteOrigin(c.env);
    const [v, usage, limits] = await Promise.all([loadStore(c.env, s, origin, false), usageOf(c.env.DB, s.id), limitsFor(c, o)]);
    return c.json({
      ...storeOut(origin, s, v),
      generated: generatedFiles(origin, s.id, s, v.faces),
      usage,
      limits: { files: limits.files, total_bytes: limits.totalBytes, file_bytes: limits.fileBytes, svg_bytes: limits.svgBytes, font_bytes: limits.fontBytes, sections: limits.sections, section_bytes: limits.sectionBytes, groups: limits.groups },
    });
  } catch (err) {
    console.error("design system files list failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.get("/api/design-systems/:slug/files/*", rateLimit(TIERS.design_file_view), async (c) => {
  const path = apiPath(c);
  if (path === null || !checkPath(path).ok) return apiError(c, 404, "not_found", "No file at that path.");
  try {
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s } = t;
    const f = await getFile(c.env.DB, s.id, path);
    if (f === null) return apiError(c, 404, "not_found", `There's no file at ${path}.`);
    return await serveFile(c, f, { cache: "private, no-store" });
  } catch (err) {
    console.error("design system file read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.put("/api/design-systems/:slug/files/*", rateLimit(TIERS.design_files), async (c) => {
  const tail = apiPath(c);
  if (tail === null || tail === "") return apiError(c, 400, "invalid_input", "Name the file in the URL: /api/design-systems/<slug>/files/assets/<Group>/<file>.", { field: "path" });
  // Who may change it is checked first (an invited editor uploads to the owner's system, under the owner's plan).
  const found = await system(c, "edit").catch((err) => { console.error("design system file target failed", err); return apiError(c, 503, "unavailable", UNAVAILABLE); });
  if (found instanceof Response) return found;
  const { s, o } = found;
  const limits = await limitsFor(c, o);
  const q = (k: string) => c.req.query(k);
  const fields: Record<string, unknown> = { group: q("group"), kind: q("kind"), family: q("family"), weight: q("weight"), style: q("style"), rights: q("rights") };
  let jsonBody: Record<string, unknown> | null = null;
  let bytes: Uint8Array;
  if ((c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    const b = await readJson(c);
    if (b instanceof Response) return b;
    jsonBody = b;
    for (const k of Object.keys(fields)) if (b[k] !== undefined) fields[k] = b[k];
    const decoded = typeof b.data === "string" ? bytesFromBase64(b.data, limits.fileBytes) : null;
    if (decoded === "too_big") return apiError(c, 413, "payload_too_large", `The file is over ${Math.round(limits.fileBytes / 1024 / 1024)} MB.`);
    if (decoded === null) return apiError(c, 400, "invalid_input", 'Send the file as the raw body, or JSON {"data": "<base64 or data: URI>"}.', { field: "data" });
    bytes = decoded;
  } else bytes = new Uint8Array(await c.req.arrayBuffer());

  const kind = fields.kind === undefined || fields.kind === "" ? null : (FILE_KINDS as readonly unknown[]).includes(fields.kind) ? (fields.kind as FileKind) : undefined;
  if (kind === undefined) return apiError(c, 400, "invalid_input", "kind is asset, font, cover or section.", { field: "kind" });
  const group = fields.group === undefined || fields.group === "" ? null : groupName(fields.group);
  if (group === null && fields.group !== undefined && fields.group !== "") return apiError(c, 400, "invalid_input", "A group's name is letters, digits, spaces, dashes and underscores, up to 40 characters.", { field: "group" });
  const info = checkPath(placePath(tail, kind, group));
  if (!info.ok) return apiError(c, 400, "invalid_input", info.error, { field: "path" });
  if (kind !== null && info.kind !== kind) return apiError(c, 400, "invalid_input", `kind says ${kind}, but ${info.path} is where a${info.kind === "asset" ? "n" : ""} ${info.kind} goes.`, { field: "kind" });
  if (group !== null && info.kind === "asset" && info.group !== group) return apiError(c, 400, "invalid_input", `group says ${group}, but the path puts it in ${info.group}.`, { field: "group" });
  if (info.kind === "font" && !(fields.rights === true || fields.rights === "yes" || fields.rights === "1" || fields.rights === "true")) {
    return apiError(c, 400, "rights_required", "Confirm you have the right to use this font on the web: send rights=yes. Most font licences that allow web use say so; Google Fonts and other open fonts (OFL) do.", { field: "rights" });
  }

  const change = await fileChange(c, s, changeBody(c, jsonBody));
  if (change instanceof Response) return change;
  try {
    if (info.groupReadme) {
      // assets/<Group>/README.md is the group's usage notes, kept with the group.
      const text = utf8Text(bytes);
      if (text === null) return apiError(c, 415, "unsupported_media_type", "A group's README is a UTF-8 Markdown file.");
      const readme = readmeText(text, limits.groupReadmeBytes);
      if (readme === "too_big") return apiError(c, 413, "payload_too_large", `A group's README can be at most ${limits.groupReadmeBytes / 1024} KB.`);
      if (!(await accountExists(c))) return signIn(c);
      await setGroupReadme(c.env, o, s.id, info.group!, readme);
      await recordFiles(c, o, s, change);
      return c.json({ path: info.path, size: bytes.length, type: "text/markdown", url: null, kind: "asset", group: info.group, group_readme: true });
    }
    const checked = await checkUpload(info, bytes, limits, { family: fields.family, weight: fields.weight, style: fields.style });
    if (!checked.ok) {
      const code = checked.status === 413 ? "payload_too_large" : checked.status === 415 ? "unsupported_media_type" : "invalid_input";
      return apiError(c, checked.status, code, checked.error);
    }
    if (!(await accountExists(c))) return signIn(c);
    const saved = await saveFile(c.env, o, s.id, { info, bytes: checked.bytes, type: checked.type, meta: checked.meta }, limits, Date.now(), c.get("user")?.id ?? null);
    if (!saved.ok) {
      if (saved.reason === "not_found") return apiError(c, 404, "not_found", "That design system is gone.");
      if (saved.reason === "case_taken") return apiError(c, 409, "path_taken", "A file with the same name in different capitals is already there. Rename one.", { field: "path" });
      if (saved.reason === "files") return planLimit(c, `This design system has the most files your plan keeps (${limits.files}). Delete some first.`);
      if (saved.reason === "sections") return apiError(c, 409, "limit_reached", `A brand book can have ${limits.sections} extra sections.`);
      return planLimit(c, `That would take this design system over ${Math.round(limits.totalBytes / 1024 / 1024)} MB of files. Delete some first.`);
    }
    if (info.kind === "cover") await dropOtherCovers(c.env, o, s.id, info.path);
    await recordFiles(c, o, s, change);
    if (!(await accountExists(c))) return gone(c, o);
    const share = s.share === "link" ? s.shareToken : null;
    return c.json(fileOut(siteOrigin(c.env), s.id, saved.file, share), saved.created ? 201 : 200);
  } catch (err) {
    console.error("design system file save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.patch("/api/design-systems/:slug/files/*", rateLimit(TIERS.design_files), async (c) => {
  const path = apiPath(c);
  if (path === null || !checkPath(path).ok) return apiError(c, 404, "not_found", "No file at that path.");
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await fileChange(c, s, changeBody(c, b));
    if (change instanceof Response) return change;
    const f = await getFile(c.env.DB, s.id, path);
    if (f === null) return apiError(c, 404, "not_found", `There's no file at ${path}.`);
    let to: ReturnType<typeof checkPath> | undefined;
    if (b.path !== undefined || b.group !== undefined) {
      const group = b.group === undefined ? f.group : groupName(b.group);
      if (group === null && b.group !== undefined) return apiError(c, 400, "invalid_input", "A group's name is letters, digits, spaces, dashes and underscores, up to 40 characters.", { field: "group" });
      let want: string;
      if (typeof b.path === "string") want = placePath(b.path, f.kind, group);
      else if (f.kind === "asset" && f.group !== null) want = `assets/${group}/${f.path.slice(`assets/${f.group}/`.length)}`;
      else return apiError(c, 400, "invalid_input", "Only assets have a group.", { field: "group" });
      to = checkPath(want);
      if (!to.ok) return apiError(c, 400, "invalid_input", to.error, { field: "path" });
    }
    let meta: FileMeta | undefined;
    if (b.family !== undefined || b.weight !== undefined || b.style !== undefined) {
      if (f.kind !== "font") return apiError(c, 400, "invalid_input", "family, weight and style are for fonts.", { field: "family" });
      meta = {};
      if (b.family !== undefined) { const v = cleanFamily(b.family); if (v === null) return apiError(c, 400, "invalid_input", "The family name is letters, digits, spaces and dashes, up to 60 characters.", { field: "family" }); meta.family = v; }
      if (b.weight !== undefined) { const v = cleanWeight(b.weight); if (v === null) return apiError(c, 400, "invalid_input", 'The weight is a number from 1 to 1000, or a range like "100 900".', { field: "weight" }); meta.weight = v; }
      if (b.style !== undefined) { const v = cleanStyle(b.style); if (v === null) return apiError(c, 400, "invalid_input", "The style is normal or italic.", { field: "style" }); meta.style = v; }
    }
    if (to === undefined && meta === undefined) return apiError(c, 400, "invalid_input", "Nothing to change: send path, group, or a font's family, weight or style.");
    const r = await changeFile(c.env, o, s.id, path, { ...(to !== undefined && to.ok ? { to } : {}), ...(meta !== undefined ? { meta } : {}) });
    if (!r.ok) {
      if (r.reason === "taken") return apiError(c, 409, "path_taken", "There's already a file with that name there.", { field: "path" });
      if (r.reason === "bad_move") return apiError(c, 400, "invalid_input", r.error ?? "That move isn't possible.", { field: "path" });
      return apiError(c, 404, "not_found", `There's no file at ${path}.`);
    }
    await recordFiles(c, o, s, change);
    return c.json(fileOut(siteOrigin(c.env), s.id, r.file, s.share === "link" ? s.shareToken : null));
  } catch (err) {
    console.error("design system file change failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.delete("/api/design-systems/:slug/files/*", rateLimit(TIERS.design_files), async (c) => {
  const path = apiPath(c);
  const info = path === null ? null : checkPath(path);
  if (path === null || info === null || !info.ok) return apiError(c, 404, "not_found", "No file at that path.");
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await fileChange(c, s, changeBody(c, null));
    if (change instanceof Response) return change;
    if (info.groupReadme) {
      await setGroupReadme(c.env, o, s.id, info.group!, null);
      await recordFiles(c, o, s, change);
      return c.json({ ok: true, deleted: path });
    }
    const removed = await deleteFile(c.env, o, s.id, path);
    if (removed === null) return apiError(c, 404, "not_found", `There's no file at ${path}.`);
    await recordFiles(c, o, s, change);
    return c.json({ ok: true, deleted: path });
  } catch (err) {
    console.error("design system file delete failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.patch("/api/design-systems/:slug/asset-groups", rateLimit(TIERS.design_files), async (c) => {
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (!Array.isArray(b.groups)) return apiError(c, 400, "invalid_input", 'Send {"groups": [{"name": "Logos", "tile": "m", "readme": "…"}, …]}: the whole list, in order.', { field: "groups" });
  const found = await system(c, "edit").catch((err) => { console.error("design system groups target failed", err); return apiError(c, 503, "unavailable", UNAVAILABLE); });
  if (found instanceof Response) return found;
  const { s, o } = found;
  const limits = await limitsFor(c, o);
  if (b.groups.length > limits.groups) return apiError(c, 400, "invalid_input", `A system can have ${limits.groups} asset groups.`, { field: "groups" });
  const out: GroupInput[] = [];
  const seen = new Set<string>();
  for (const [i, g] of b.groups.entries()) {
    if (typeof g !== "object" || g === null) return apiError(c, 400, "invalid_input", `groups[${i}] must be an object.`, { field: "groups" });
    const r = g as Record<string, unknown>;
    const name = groupName(r.name);
    if (name === null) return apiError(c, 400, "invalid_input", `groups[${i}].name: letters, digits, spaces, dashes and underscores, up to 40 characters.`, { field: "groups" });
    if (seen.has(name.toLowerCase())) return apiError(c, 400, "invalid_input", `Two groups are called "${name}".`, { field: "groups" });
    seen.add(name.toLowerCase());
    const tile = r.tile === undefined ? "m" : (TILES as readonly unknown[]).includes(r.tile) ? (r.tile as Tile) : null;
    if (tile === null) return apiError(c, 400, "invalid_input", `groups[${i}].tile is l, m, s or xs.`, { field: "groups" });
    const readme = readmeText(r.readme, limits.groupReadmeBytes);
    if (readme === "too_big") return apiError(c, 413, "payload_too_large", `groups[${i}].readme is over ${limits.groupReadmeBytes / 1024} KB.`);
    const from = r.from === undefined || r.from === null ? undefined : groupName(r.from);
    if (from === null) return apiError(c, 400, "invalid_input", `groups[${i}].from isn't a group's name.`, { field: "groups" });
    out.push({ name, tile, readme, ...(from !== undefined ? { from } : {}) });
  }
  const change = await fileChange(c, s, changeBody(c, b));
  if (change instanceof Response) return change;
  try {
    if (!(await accountExists(c))) return signIn(c);
    const r = await setGroups(c.env, o, s.id, out);
    if (!r.ok) {
      if (r.reason === "taken") return apiError(c, 409, "path_taken", "Renaming that group would give two files the same name.", { field: "groups" });
      if (r.reason === "too_long") return apiError(c, 400, "invalid_input", "That name would make a file's path longer than 200 characters.", { field: "groups" });
      return apiError(c, 404, "not_found", "That design system is gone.");
    }
    await recordFiles(c, o, s, change);
    if (!(await accountExists(c))) return gone(c, o);
    const [list, groups] = await Promise.all([listFiles(c.env.DB, s.id), listGroups(c.env.DB, s.id)]);
    return c.json({ asset_groups: groupsInOrder(groups, list).map((g) => groupOut(g, list)) });
  } catch (err) {
    console.error("design system asset groups failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

files.patch("/api/design-systems/:slug/sections", rateLimit(TIERS.design_files), async (c) => {
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (!Array.isArray(b.order) || b.order.length > 100 || !b.order.every((p) => typeof p === "string")) {
    return apiError(c, 400, "invalid_input", 'Send {"order": ["sections/voice.md", "sections/logo-use.md", …]}.', { field: "order" });
  }
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await fileChange(c, s, changeBody(c, b));
    if (change instanceof Response) return change;
    await orderSections(c.env, o, s.id, b.order as string[]);
    await recordFiles(c, o, s, change);
    const list = await listFiles(c.env.DB, s.id);
    const origin = siteOrigin(c.env);
    return c.json({ sections: list.filter((f) => f.kind === "section").sort((x, y) => x.position - y.position).map((f) => fileOut(origin, s.id, f)) });
  } catch (err) {
    console.error("design system sections order failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- Public reads ----------------------------------------------------------------------------

/**
 * A file under the brand book's key, for anyone who may open the book
 * (routes/design-target.ts book): by id for the owner, their team and the
 * people it's shared with (signed in), by share token for anyone while
 * shared by link. ?version=<n> serves that version's copy, for people who
 * can edit the system (the book's version view).
 */
files.get("/ds/:key/files/*", rateLimit(TIERS.design_file_view), async (c) => {
  const key = c.req.param("key") ?? "";
  const path = bookPath(c);
  if (!BOOK_KEY.test(key) || path === null || !checkPath(path).ok) return notFound();
  try {
    const b = await book(c, { versions: false });
    if (b instanceof Response) return b;
    const vq = c.req.query("version");
    let f: DsFile | null;
    if (vq !== undefined) {
      if (!levelAtLeast(b.level, "edit") || !/^[1-9][0-9]{0,8}$/.test(vq)) return notFound();
      const got = await getSystemVersion(c.env, b.system.owner, b.system.id, Number(vq));
      f = got === null ? null : (versionFiles(b.system.id, got.snapshot.extras).files.find((x) => x.path === path) ?? null);
    } else f = await getFile(c.env.DB, b.system.id, path);
    if (f === null) return notFound();
    const fresh = c.req.query("v") === f.sha256.slice(0, 16);
    return await serveFile(c, f, { cache: fresh ? "private, max-age=3600" : "private, no-store" });
  } catch (err) {
    console.error("brand book file read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
});

/**
 * An uploaded font, public by the system's id like its logos: published
 * pages on any origin load it through tokens.css. Fonts only; served with
 * CORS, nosniff and a sandboxing CSP; ?v=<hash> names the exact file, so it
 * caches for good.
 */
files.get("/brand/:kit/fonts/:file", async (c) => {
  const kit = c.req.param("kit") ?? "";
  const name = decodeUrlPath(c.req.param("file") ?? "");
  if (!/^[A-Za-z0-9]{8,32}$/.test(kit) || name === null || name.includes("/")) return notFound();
  const info = checkPath(`fonts/${name}`);
  if (!info.ok || info.kind !== "font") return notFound();
  try {
    const f = await getFile(c.env.DB, kit, info.path);
    if (f === null || f.kind !== "font") return notFound();
    const fresh = c.req.query("v") === f.sha256.slice(0, 16);
    return await serveFile(c, f, { cache: fresh ? "public, max-age=31536000, immutable" : "public, max-age=300" });
  } catch (err) {
    console.error("design system font read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
});

export { files as designFiles };

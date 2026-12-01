import { lockedGateMaterial } from "../lib/room-lock.ts";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppBindings } from "../types.js";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { networkKey } from "../lib/visitor-key.js";
import { underBurstLimit } from "../lib/burst-limit.js";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { siteOrigin } from "../lib/origin.ts";
import { pageViewCounts } from "../lib/view-counts.ts";
import { log } from "../lib/log.ts";
import { DOWNLOAD_TOKEN_SECONDS, mintPanelToken, verifyPanelToken, type PanelPurpose } from "../lib/data-panel.ts";
import { listSources, pageDataFlags, type SourceRow } from "../lib/source-store.ts";
import { DATASET_NAME, listPageDatasets, readPageDataset } from "../lib/page-data-write.ts";

/** The page's datasets with their values (lib/page-data-write.ts), at most `max`, newest first. */
async function readDatasets(db: D1Database, pageId: string, max = 30): Promise<Map<string, { value: unknown; updatedAt: number }>> {
  const list = (await listPageDatasets(db, pageId)).slice(0, max);
  const out = new Map<string, { value: unknown; updatedAt: number }>();
  for (const d of await Promise.all(list.map((s) => readPageDataset(db, pageId, s.name)))) if (d !== null) out.set(d.name, { value: d.value, updatedAt: d.updatedAt });
  return out;
}
import { sourceHost, sourceSummary } from "../lib/source-kinds.ts";
import { isPerViewer } from "../lib/viewer-sources.ts";
import { columnsOf, type Row } from "../lib/source-transform.ts";
import { describeSchedule } from "../lib/source-schedule.ts";
import { fileSlug, rowsToTable, tableToCsv, tableToXlsx, XLSX_TYPE } from "../lib/table-file.ts";
import { DOWNLOADS_PER_HOUR, PANEL_PREVIEW_ROWS, TABLE_LINK_SECONDS, TABLE_MAX_BYTES, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "../lib/source-limits.ts";
import { previewRow } from "./sources.ts";

/**
 * The page's side of data sources (lib/data-panel.ts draws the panel):
 * - POST /c/:id/sources          { token } → the page's datasets: what each is, where
 *                                it comes from (no secrets), when it was updated, a
 *                                preview and download links
 * - GET  /c/:id/dl/:name.csv     a dataset as CSV (or .xlsx), with ?t=<download token>
 * - POST /c/:id/table            { token, format, name, columns, rows } → { url }: a
 *                                table on the page, as a file, once
 * - GET  /c/:id/tdl/:key         that file (one use, TABLE_LINK_SECONDS)
 *
 * The token is the panel token the page was served with (or a download
 * token from the list). Every call checks: the page is live and has an
 * owner, its view limit isn't used up (the D1 count), the gate (PIN or
 * people list) is the one the token was minted under, and the owner shows
 * the panel to this visitor (everyone, or the signed-in owner only).
 * Downloads also need: no view limit on the page (like PDFs, a file
 * outlives its views), except for the owner. Tables need the owner's
 * "let viewers download tables" (allow_table_download), or the owner.
 *
 * Mounted before the data layer's routes (index.ts), so its 16 KB body cap
 * doesn't apply to tables; this router caps them at TABLE_MAX_BYTES.
 */
const dataPanel = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATASET_FILE = /^([A-Za-z0-9_.-]{1,64})\.(csv|xlsx)$/;
const TABLE_KEY = /^([A-Za-z0-9_-]{22})\.(csv|xlsx)$/;

type C = Context<AppBindings>;

function problem(c: C, status: 400 | 403 | 404 | 410 | 413 | 422 | 429 | 503, code: string, error: string): Response {
  return c.json({ error, code }, status);
}

type Visit = { page: LoadedPage; owner: boolean; gate: string; viewLimited: boolean; settings: Awaited<ReturnType<typeof pageDataFlags>> };

async function visit(c: C, token: unknown, purpose: PanelPurpose): Promise<Visit | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return problem(c, 404, "not_found", "Page not found");
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COLLECT_BURST, network))) {
    c.header("Retry-After", "60");
    return problem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (!usableSecret(c.env.SESSION_SECRET)) return problem(c, 503, "unavailable", "Data isn't set up on this server.");
  const check = await verifyPanelToken(c.env.SESSION_SECRET, id, token, Math.floor(Date.now() / 1000), purpose);
  if (!check.ok) return problem(c, 403, check.reason === "expired" ? "expired" : "forbidden", check.reason === "expired" ? "This link has expired. Reload the page and try again." : "Reload the page and try again.");
  let page: LoadedPage | null;
  let settings: Visit["settings"];
  let owner = false;
  try {
    page = await loadPage(c.env, id);
    if (page === null) return problem(c, 410, "gone", "This page is gone.");
    if (page.row.ownerId === null) return problem(c, 404, "not_found", "This page has no data.");
    const [views, flags, entries] = await Promise.all([
      page.row.reads === null ? Promise.resolve(null) : pageViewCounts(c.env.DB, [id]),
      pageDataFlags(c.env.DB, id),
      page.row.access === "people" ? getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)) : Promise.resolve([] as string[]),
    ]);
    settings = flags;
    // The owner's token counts only while that account owns the page (a transfer ends it).
    owner = check.ownerId !== null && check.ownerId === page.row.ownerId;
    // The view limit, from the D1 count (the KV copy lags behind).
    if (page.row.reads !== null) {
      const count = views?.get(id) ?? page.kv?.readCount ?? 0;
      if (count >= page.row.reads && !owner) return problem(c, 410, "gone", "This page has reached its view limit.");
    }
    const gate = await pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(page.row.pin, page.row.access, entries, leadGated(page.row))));
    if (gate !== check.gate) return problem(c, 403, "expired", "This page's access changed. Reload it.");
  } catch {
    return problem(c, 503, "unavailable", "Couldn't reach storage. Try again.");
  }
  if (!owner && settings.dataPanel !== "everyone" && purpose !== "d") return problem(c, 403, "hidden", "The owner hasn't shared this page's data.");
  return { page, owner, gate: check.gate, viewLimited: page.row.reads !== null, settings };
}

async function downloadSlot(c: C, id: string): Promise<Response | null> {
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  try {
    if (await takeDurableSlot(c.env.DB, `dl:${id}:${network}`, DOWNLOADS_PER_HOUR, Date.now())) return null;
  } catch {
    return problem(c, 503, "unavailable", "Couldn't check the download limit. Try again.");
  }
  c.header("Retry-After", "600");
  return problem(c, 429, "rate_limited", "Too many downloads from here. Try again later.");
}

function fileHeaders(type: string, filename: string): Headers {
  return new Headers({
    "Content-Type": type,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Robots-Tag": "noindex",
  });
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

async function readBody(c: C): Promise<Record<string, unknown> | Response> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return problem(c, 413, "too_large", "That's too much to send.");
  }
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return problem(c, 400, "invalid_json", "Send a JSON object.");
}

dataPanel.use("/c/:id/table", bodyLimit({ maxSize: TABLE_MAX_BYTES + 4096, onError: (c) => c.json({ error: "That table is too big to download here.", code: "too_large" }, 413) }));
dataPanel.use("/c/:id/sources", bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: "Request body too large.", code: "too_large" }, 413) }));
dataPanel.use("/c/*", async (c, next) => {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
});

/** A dataset as the panel shows it. Never the source's settings beyond its summary, never a secret. */
function datasetView(name: string, rows: unknown[] | null, source: SourceRow | null, updatedAt: number | null, owner: boolean) {
  const list = (rows ?? []).filter((r): r is Row => typeof r === "object" && r !== null && !Array.isArray(r));
  const columns = list.length > 0 ? columnsOf(list) : (source?.columns ?? []);
  return {
    name,
    description: source?.description ?? "",
    kind: source?.kind ?? "pushed",
    summary: source ? sourceSummary(source.kind, source.config) : "Written by the page's owner",
    updated_at: iso(source ? (source.lastOkAt ?? updatedAt) : updatedAt),
    next_refresh_at: source && !source.paused ? iso(source.nextRunAt) : null,
    schedule_text: source ? describeSchedule(source.schedule) : null,
    status: source?.lastStatus ?? (rows ? "ok" : null),
    // The owner sees why a refresh failed (secrets already taken out); viewers only that it did.
    error: owner && source?.lastStatus === "error" ? source.lastError : null,
    rows: rows ? list.length : null,
    columns,
    preview: list.slice(0, PANEL_PREVIEW_ROWS).map(previewRow),
  };
}

dataPanel.post("/c/:id/sources", async (c) => {
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const v = await visit(c, body.token, "p");
  if (v instanceof Response) return v;
  const id = v.page.row.id;
  let sourcesList: SourceRow[];
  let data: Awaited<ReturnType<typeof readDatasets>>;
  try {
    [sourcesList, data] = await Promise.all([listSources(c.env.DB, id), readDatasets(c.env.DB, id)]);
  } catch {
    return problem(c, 503, "unavailable", "Couldn't load the data. Try again.");
  }
  const byName = new Map(sourcesList.filter((s) => s.ownerId === v.page.row.ownerId).map((s) => [s.name, s]));
  const names = [...new Set([...byName.keys(), ...data.keys()])];
  const downloads = v.owner || !v.viewLimited;
  const origin = siteOrigin(c.env);
  const dlToken = downloads
    ? await mintPanelToken(c.env.SESSION_SECRET, id, Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_SECONDS, v.gate, v.owner ? v.page.row.ownerId : null, "d")
    : null;
  const datasets = names.map((n) => {
    const src = byName.get(n);
    // Per viewer (lib/viewer-sources.ts): no rows here at all, only where each viewer opens their own.
    if (src !== undefined && isPerViewer(src)) {
      return {
        name: n, description: src.description, kind: src.kind, summary: sourceSummary(src.kind, src.config), per_viewer: true, app: sourceHost(src.kind, src.config),
        connect_url: `${origin}/p/${encodeURIComponent(id)}/source/${encodeURIComponent(n)}`,
        updated_at: null, next_refresh_at: null, schedule_text: null, status: null, error: null, rows: null, columns: [], preview: [], csv_url: null, xlsx_url: null,
      };
    }
    const d = data.get(n);
    const rows = d && Array.isArray(d.value) ? d.value : null;
    const view = datasetView(n, rows, byName.get(n) ?? null, d?.updatedAt ?? null, v.owner);
    const has = rows !== null;
    return {
      ...view,
      csv_url: dlToken && has ? `${origin}/c/${encodeURIComponent(id)}/dl/${encodeURIComponent(n)}.csv?t=${encodeURIComponent(dlToken)}` : null,
      xlsx_url: dlToken && has ? `${origin}/c/${encodeURIComponent(id)}/dl/${encodeURIComponent(n)}.xlsx?t=${encodeURIComponent(dlToken)}` : null,
    };
  });
  return c.json({
    id,
    now: new Date().toISOString(),
    owner: v.owner,
    tables: v.owner || v.settings.allowTables,
    datasets,
    ...(downloads ? {} : { downloads_off: "Downloads are off on pages with a view limit." }),
  });
});

dataPanel.get("/c/:id/dl/:file", async (c) => {
  const m = DATASET_FILE.exec(c.req.param("file") ?? "");
  if (m === null) return problem(c, 404, "not_found", "Not found");
  const [, name, format] = m as unknown as [string, string, "csv" | "xlsx"];
  const v = await visit(c, c.req.query("t"), "d");
  if (v instanceof Response) return v;
  if (!v.owner && v.viewLimited) return problem(c, 403, "downloads_off", "Downloads are off on pages with a view limit.");
  if (!v.owner && v.settings.dataPanel !== "everyone") return problem(c, 403, "hidden", "The owner hasn't shared this page's data.");
  const limited = await downloadSlot(c, v.page.row.id);
  if (limited !== null) return limited;
  if (!DATASET_NAME.test(name)) return problem(c, 404, "not_found", "Not found");
  let rows: unknown[] | undefined;
  try {
    const d = await readPageDataset(c.env.DB, v.page.row.id, name);
    rows = d && Array.isArray(d.value) ? d.value : undefined;
  } catch {
    return problem(c, 503, "unavailable", "Couldn't load the data. Try again.");
  }
  if (rows === undefined) return problem(c, 404, "not_found", "That dataset isn't on this page (yet), or isn't a table.");
  const list = rows.filter((r): r is Row => typeof r === "object" && r !== null && !Array.isArray(r));
  const columns = columnsOf(list);
  const table = rowsToTable(list, columns);
  const day = new Date().toISOString().slice(0, 10);
  const filename = `${fileSlug(v.page.row.title ?? v.page.row.id, v.page.row.id)}-${name}-${day}.${format}`;
  log("info", "dataset_download", { page: v.page.row.id, dataset: name, format, rows: list.length, owner: v.owner });
  if (format === "csv") return new Response(tableToCsv(columns, table), { headers: fileHeaders("text/csv; charset=utf-8", filename) });
  return new Response(await tableToXlsx(columns, table, name), { headers: fileHeaders(XLSX_TYPE, filename) });
});

type Stashed = { format: "csv" | "xlsx"; name: string; title: string; columns: string[]; rows: string[][] };

function tableKey(id: string, key: string): string {
  return `tdl:${id}:${key}`;
}

dataPanel.post("/c/:id/table", async (c) => {
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const v = await visit(c, body.token, "p");
  if (v instanceof Response) return v;
  if (!v.owner && !v.settings.allowTables) return problem(c, 403, "tables_off", "The owner hasn't turned on table downloads for this page.");
  if (!v.owner && v.viewLimited) return problem(c, 403, "downloads_off", "Downloads are off on pages with a view limit.");
  const format = body.format;
  if (format !== "csv" && format !== "xlsx") return problem(c, 400, "invalid_input", "format is csv or xlsx");
  const columns = body.columns;
  const rows = body.rows;
  const cellOk = (x: unknown) => typeof x === "string" && x.length <= 32_767;
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > TABLE_MAX_COLUMNS || !columns.every(cellOk)) {
    return problem(c, 400, "invalid_input", `A table has 1 to ${TABLE_MAX_COLUMNS} columns.`);
  }
  if (!Array.isArray(rows) || rows.length > TABLE_MAX_ROWS || !rows.every((r) => Array.isArray(r) && r.length <= TABLE_MAX_COLUMNS * 2 && r.every(cellOk))) {
    return problem(c, 400, "invalid_input", `A table has up to ${TABLE_MAX_ROWS} rows of text cells.`);
  }
  const name = typeof body.name === "string" ? body.name.slice(0, 80) : "table";
  const limited = await downloadSlot(c, v.page.row.id);
  if (limited !== null) return limited;
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const stashed: Stashed = { format, name, title: v.page.row.title ?? v.page.row.id, columns: columns as string[], rows: rows as string[][] };
  try {
    await c.env.PAGES_KV.put(tableKey(v.page.row.id, key), JSON.stringify(stashed), { expirationTtl: Math.max(60, TABLE_LINK_SECONDS) });
  } catch {
    return problem(c, 503, "unavailable", "Couldn't make the file. Try again.");
  }
  return c.json({ url: `${siteOrigin(c.env)}/c/${encodeURIComponent(v.page.row.id)}/tdl/${key}.${format}`, expires_in: TABLE_LINK_SECONDS });
});

dataPanel.get("/c/:id/tdl/:file", async (c) => {
  const id = c.req.param("id") ?? "";
  const m = TABLE_KEY.exec(c.req.param("file") ?? "");
  if (!PAGE_ID.test(id) || m === null) return problem(c, 404, "not_found", "Not found");
  const [, key, format] = m as unknown as [string, string, "csv" | "xlsx"];
  let raw: string | null;
  try {
    raw = await c.env.PAGES_KV.get(tableKey(id, key));
  } catch {
    return problem(c, 503, "unavailable", "Couldn't load the file. Try again.");
  }
  if (raw === null) return problem(c, 410, "gone", "This download link has been used or has expired. Click the download button again.");
  // One use.
  c.executionCtx.waitUntil(c.env.PAGES_KV.delete(tableKey(id, key)).catch(() => {}));
  let t: Stashed;
  try {
    t = JSON.parse(raw) as Stashed;
  } catch {
    return problem(c, 410, "gone", "This download link has expired.");
  }
  if (t.format !== format) return problem(c, 404, "not_found", "Not found");
  const day = new Date().toISOString().slice(0, 10);
  const filename = `${fileSlug(t.title, id)}-${fileSlug(t.name)}-${day}.${format}`;
  if (format === "csv") return new Response(tableToCsv(t.columns, t.rows), { headers: fileHeaders("text/csv; charset=utf-8", filename) });
  return new Response(await tableToXlsx(t.columns, t.rows, t.name), { headers: fileHeaders(XLSX_TYPE, filename) });
});

export { dataPanel };

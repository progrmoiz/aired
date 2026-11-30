import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * publish_site on both aired MCP servers (the hosted one, routes/mcp.ts, and
 * the stdio one, apps/mcp): a multi-file site (index.html plus CSS, JS,
 * images and other pages) from a map of path to content, published as one
 * link. It calls the HTTP API (routes/sites.ts) through `call`, so the zip
 * and path rules, plan limits, tokens and rate limits are the API's. The
 * only runtime import is zod, like lib/mcp-opens.ts.
 */

export type SiteCall = (method: "POST" | "PUT", path: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: unknown }>;

export type SiteToolDeps = {
  call: SiteCall;
  /** The signed-in account's login, or null when anonymous. */
  login: () => string | null;
  /** After a publish or token update: the stdio server keeps the token on disk. */
  onPublished?: (r: { id: string; url: string; update_token: string | null; title: string | null }) => void;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

export const siteOutputShape = {
  id: z.string(),
  url: z.string().describe("The site's link: it opens index.html; /assets/app.css under it serves that file"),
  update_token: z.string().nullable().describe("Keep it to update the site (null when you updated your own site without one)"),
  expiresAt: z.string().nullable(),
  version: z.number().nullable(),
  updated: z.boolean(),
  files: z.number().describe("Files stored"),
  bytes: z.number(),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })).describe("Files left out (hidden files, types a static site doesn't use)"),
  owner: z.string().nullable().describe("The account it belongs to; null for an anonymous site"),
  claim_url: z.string().nullable().describe("Anonymous sites: open it signed in to keep the site in an account"),
};

type SiteOut = z.infer<z.ZodObject<typeof siteOutputShape>>;

function apiFail(status: number, body: unknown): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  const code = typeof e.code === "string" ? e.code : isObj(body) && typeof body.code === "string" ? body.code : null;
  const upgrade = typeof e.upgrade_url === "string" ? e.upgrade_url : isObj(body) && typeof body.upgrade_url === "string" ? body.upgrade_url : null;
  if (code === "plan_limit" && upgrade !== null) {
    const said = isObj(body) && typeof body.message === "string" ? body.message : message;
    return fail(`${said}\nA person needs to open this link to upgrade: ${upgrade}\nAgents can't pay. Pass the link to the user.`);
  }
  return fail(message);
}

export function siteOut(body: unknown, updated: boolean, owner: string | null): SiteOut {
  const b = isObj(body) ? body : {};
  const site = isObj(b.site) ? b.site : {};
  return {
    id: String(b.id ?? ""),
    url: String(b.url ?? ""),
    update_token: typeof b.update_token === "string" ? b.update_token : null,
    expiresAt: typeof b.expiresAt === "string" ? b.expiresAt : null,
    version: typeof b.version === "number" ? b.version : null,
    updated,
    files: typeof site.files === "number" ? site.files : 0,
    bytes: typeof site.bytes === "number" ? site.bytes : 0,
    skipped: (Array.isArray(site.skipped) ? site.skipped : []).filter(isObj).map((s) => ({ path: String(s.path ?? ""), reason: String(s.reason ?? "") })),
    owner,
    claim_url: typeof b.claim_url === "string" ? b.claim_url : null,
  };
}

export function siteText(o: SiteOut): string {
  const lines = [`${o.updated ? "Updated" : "Published"} a ${o.files}-file site: ${o.url}`];
  if (o.update_token !== null) lines.push(`Update token: ${o.update_token}`, "Pass id and update_token to publish_site to replace its files.");
  if (o.owner !== null) lines.push(`${o.owner === "" ? "In your account" : `In @${o.owner}'s account`}${o.expiresAt === null ? ", permanent" : ""}.`);
  if (o.expiresAt !== null) lines.push(`Expires ${o.expiresAt}.`);
  if (o.claim_url !== null) lines.push(`To keep this site in an aired account, open: ${o.claim_url}`);
  if (o.skipped.length > 0) lines.push(`Left out: ${o.skipped.slice(0, 5).map((s) => `${s.path} (${s.reason})`).join(", ")}${o.skipped.length > 5 ? ", …" : ""}`);
  return lines.join("\n");
}

export const PUBLISH_SITE_DESCRIPTION =
  "Publish a multi-file site (index.html plus CSS, JS, images, fonts and other pages) to one shareable link. " +
  "Send files as a map of path to content: a string for text files, or {\"base64\": \"…\"} for binary files like images and fonts. " +
  "index.html is required at the top; link files with relative paths (assets/app.css, about.html). Root-relative links (/assets/app.css) to files in the site are fixed for you. " +
  "Static files only: programs and server code are refused, hidden files and other types are left out. Free: 20 files, 5 MB; Pro: 500 files, 50 MB. " +
  "For a single page use publish_html instead. To replace the files later, pass id (and update_token, unless it's your own site). PIN, view limit and expiry work as for any page (set_options).";

export function registerSiteTool(server: McpServer, deps: SiteToolDeps): void {
  server.registerTool(
    "publish_site",
    {
      title: "Publish a multi-file site",
      description: PUBLISH_SITE_DESCRIPTION,
      inputSchema: {
        files: z
          .record(z.union([z.string(), z.object({ base64: z.string().describe("The file's bytes, base64") })]))
          .describe('Path to content, e.g. {"index.html": "<!doctype html>…", "assets/app.css": "body{…}", "logo.png": {"base64": "iVBOR…"}}'),
        title: z.string().optional().describe("Site title (default: index.html's <title>)"),
        pin: z.string().max(64).optional().describe("PIN to protect it (new sites)"),
        ttl_seconds: z.number().max(31_536_000).optional().describe("Time to live in seconds (new sites; default 7 days when anonymous)"),
        permanent: z.boolean().optional().describe("Never expires (new sites)"),
        id: z.string().optional().describe("Replace this page's files instead of making a new site"),
        update_token: z.string().optional().describe("The page's update token (not needed for your own pages when signed in)"),
        message: z.string().max(200).optional().describe("A short note kept with this version in the page's history"),
      },
      outputSchema: siteOutputShape,
      annotations: { title: "Publish a multi-file site", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ files, title, pin, ttl_seconds, permanent, id, update_token, message }) => {
      const login = deps.login();
      if (id !== undefined) {
        if (!PAGE_ID.test(id)) return fail("That isn't a page id.");
        if (update_token === undefined && login === null) return fail("Pass the page's update_token with its id, or sign in.");
        // The token goes in X-Update-Token: the API checks it before reading the files.
        const res = await deps.call(
          "PUT",
          `/api/pages/${encodeURIComponent(id)}/site`,
          { files, ...(title !== undefined ? { title } : {}), ...(message !== undefined ? { message } : {}) },
          update_token !== undefined ? { "X-Update-Token": update_token } : {},
        );
        if (res.status !== 200) return apiFail(res.status, res.body);
        // A token update may be of a page the caller doesn't own: don't claim it's theirs.
        const out = siteOut(res.body, true, update_token === undefined ? login : null);
        if (out.update_token !== null) deps.onPublished?.({ id: out.id, url: out.url, update_token: out.update_token, title: title ?? null });
        return { content: [{ type: "text", text: siteText(out) }], structuredContent: out };
      }
      const res = await deps.call("POST", "/api/sites", {
        files,
        ...(title !== undefined ? { title } : {}),
        ...(pin !== undefined ? { pin } : {}),
        ...(typeof ttl_seconds === "number" ? { ttl: ttl_seconds } : {}),
        ...(typeof permanent === "boolean" ? { permanent } : {}),
        ...(message !== undefined ? { message } : {}),
      });
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = siteOut(res.body, false, login);
      deps.onPublished?.({ id: out.id, url: out.url, update_token: out.update_token, title: title ?? null });
      return { content: [{ type: "text", text: siteText(out) }], structuredContent: out };
    },
  );
}

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Custom domains on both aired MCP servers (the hosted one, routes/mcp.ts,
 * and the stdio one, apps/mcp): add_domain, list_domains, domain_status,
 * set_domain_page and remove_domain. Each calls the HTTP API
 * (routes/domains.ts) through `call`, so ownership, the plan and rate
 * limits are the API's. The only runtime import is zod, like
 * lib/mcp-opens.ts.
 *
 * Hostnames, paths and page ids come back from the API already checked;
 * they still go into the text as JSON strings, one line each.
 */

export type DomainsCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export type DomainsToolDeps = { call: DomainsCall; signedIn: () => boolean; signInText: string };

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 300)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
const bare = (h: string): string => h.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");

function apiFail(status: number, body: unknown, signInText: string): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  if (status === 401) return fail(`${message}\n${signInText}`);
  if (e.code === "plan_limit" && typeof e.upgrade_url === "string") {
    return fail(`${message}\nA person needs to open this link to upgrade: ${e.upgrade_url}\nAgents can't pay. Pass the link to the user.`);
  }
  return fail(message);
}

// --- Shapes ------------------------------------------------------------------

const recordShape = z.object({ type: z.string(), name: z.string(), value: z.string(), purpose: z.string().describe("routing (the CNAME), ownership (the TXT that proves the domain is yours) or certificate") });
const domainShape = {
  hostname: z.string(),
  status: z.string().describe("pending (waiting for DNS), active (pages open there), failed or moved"),
  status_text: z.string(),
  url: z.string(),
  records: z.array(recordShape).describe("The DNS records the domain's owner adds at their DNS provider"),
  errors: z.array(z.string()),
  default_page_id: z.string().nullable().describe("The page at the domain's root"),
  paths: z.array(z.object({ path: z.string(), page_id: z.string(), url: z.string() })),
};

export const domainOutputShapes = {
  add_domain: domainShape,
  domain_status: domainShape,
  list_domains: {
    enabled: z.boolean().describe("false while custom domains are switched off on this server"),
    limit: z.number().describe("How many domains the plan connects (Free 0, Pro 1)"),
    domains: z.array(z.object(domainShape)),
  },
  set_domain_page: { hostname: z.string(), path: z.string().nullable().describe("null: the domain's root"), page_id: z.string().nullable(), url: z.string() },
  remove_domain: { hostname: z.string(), removed: z.boolean() },
};

type DomainOut = { hostname: string; status: string; status_text: string; url: string; records: Array<{ type: string; name: string; value: string; purpose: string }>; errors: string[]; default_page_id: string | null; paths: Array<{ path: string; page_id: string; url: string }> };

export function domainOut(b: unknown): DomainOut {
  const d = isObj(b) ? b : {};
  const s = (v: unknown) => String(v ?? "");
  return {
    hostname: s(d.hostname),
    status: s(d.status),
    status_text: s(d.status_text),
    url: s(d.url),
    records: (Array.isArray(d.records) ? d.records : []).filter(isObj).map((r) => ({ type: s(r.type), name: s(r.name), value: s(r.value), purpose: s(r.purpose) })),
    errors: (Array.isArray(d.errors) ? d.errors : []).map(s),
    default_page_id: typeof d.default_page_id === "string" ? d.default_page_id : null,
    paths: (Array.isArray(d.paths) ? d.paths : []).filter(isObj).map((p) => ({ path: s(p.path), page_id: s(p.page_id), url: s(p.url) })),
  };
}

export function domainText(d: DomainOut): string {
  const lines = [`${q(d.hostname)}: ${d.status}. ${d.status_text}`];
  if (d.status !== "active") {
    lines.push("Tell the user to add these DNS records at their DNS provider (DNS only, not proxied):");
    for (const r of d.records) lines.push(`  ${r.type} ${q(r.name)} -> ${q(r.value)}`);
    for (const e of d.errors) lines.push(`  Note: ${q(e)}`);
    lines.push("Then check with domain_status. It usually goes live within minutes.");
  }
  if (d.default_page_id !== null) lines.push(`Root: ${q(d.default_page_id)}`);
  for (const p of d.paths) lines.push(`/${p.path} -> ${q(p.page_id)} (${p.url})`);
  return lines.join("\n");
}

// --- Descriptions --------------------------------------------------------------------

const ADD_DESCRIPTION =
  "Connect a custom domain (Pro): the user's own subdomain, like share.yourco.com, where their pages then open (share.yourco.com/<path> or /<page-id>). " +
  "Answers two DNS records the user adds at their DNS provider: a CNAME to customers.aired.sh and a TXT that proves the domain is theirs. Subdomains only (no apex like yourco.com). " +
  "Ask the user which subdomain first. Free accounts get an upgrade link for a person to open.";
const STATUS_DESCRIPTION = "A custom domain's status, checked with Cloudflare again: pending until the DNS records are in place and the certificate is issued, then active. Also its records and mapped paths.";
const LIST_DESCRIPTION = "The account's custom domains with their status, DNS records and which pages show at which paths, and how many the plan connects.";
const SET_PAGE_DESCRIPTION =
  "Choose which page opens at a path on a custom domain: path q4-report makes https://<hostname>/q4-report show the page. Leave path out for the domain's root. " +
  "page_id null removes the path (or clears the root). Any of the user's pages also opens at https://<hostname>/<page-id> without this. " +
  "A page with a PIN or a list of people sends visitors to its sign-in on aired.sh.";
const REMOVE_DESCRIPTION = "Remove a custom domain: pages stop opening there at once; their aired.sh links keep working. Ask the user first.";

const hostnameArg = z.string().describe("The domain, e.g. share.yourco.com");

export function registerDomainTools(server: McpServer, deps: DomainsToolDeps): void {
  const one = async (method: "GET" | "POST", path: string, body?: unknown): Promise<ToolResult> => {
    if (!deps.signedIn()) return fail(deps.signInText);
    const res = await deps.call(method, path, body);
    if (res.status !== 200 && res.status !== 201) return apiFail(res.status, res.body, deps.signInText);
    const out = domainOut(res.body);
    return { content: [{ type: "text", text: domainText(out) }], structuredContent: out };
  };
  const at = (hostname: string) => `/api/domains/${encodeURIComponent(bare(hostname))}`;

  server.registerTool(
    "add_domain",
    {
      title: "Connect a custom domain",
      description: ADD_DESCRIPTION,
      inputSchema: { hostname: hostnameArg },
      outputSchema: domainOutputShapes.add_domain,
      annotations: { title: "Connect a custom domain", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ hostname }) => one("POST", "/api/domains", { hostname: bare(hostname) }),
  );

  server.registerTool(
    "list_domains",
    {
      title: "List custom domains",
      description: LIST_DESCRIPTION,
      inputSchema: {},
      outputSchema: domainOutputShapes.list_domains,
      annotations: { title: "List custom domains", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (!deps.signedIn()) return fail(deps.signInText);
      const res = await deps.call("GET", "/api/domains");
      if (res.status !== 200) return apiFail(res.status, res.body, deps.signInText);
      const b = isObj(res.body) ? res.body : {};
      const out = { enabled: b.enabled === true, limit: typeof b.limit === "number" ? b.limit : 0, domains: (Array.isArray(b.domains) ? b.domains : []).map(domainOut) };
      const text = !out.enabled
        ? "Custom domains aren't switched on for this aired server yet."
        : out.domains.length === 0
          ? out.limit < 1 ? "No custom domains. They come with Pro." : `No custom domains yet; the plan connects ${out.limit}. Add one with add_domain.`
          : out.domains.map(domainText).join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: out };
    },
  );

  server.registerTool(
    "domain_status",
    {
      title: "Check a custom domain",
      description: STATUS_DESCRIPTION,
      inputSchema: { hostname: hostnameArg },
      outputSchema: domainOutputShapes.domain_status,
      annotations: { title: "Check a custom domain", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ hostname }) => one("GET", at(hostname)),
  );

  server.registerTool(
    "set_domain_page",
    {
      title: "Show a page on a custom domain",
      description: SET_PAGE_DESCRIPTION,
      inputSchema: {
        hostname: hostnameArg,
        path: z.string().optional().describe("1 to 64 lowercase letters, digits and dashes, e.g. q4-report. Leave out for the root"),
        page_id: z.string().nullable().describe("The page to show (from list_pages), or null to remove"),
      },
      outputSchema: domainOutputShapes.set_domain_page,
      annotations: { title: "Show a page on a custom domain", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ hostname, path, page_id }) => {
      if (!deps.signedIn()) return fail(deps.signInText);
      if (page_id !== null && !PAGE_ID.test(page_id)) return fail("That isn't a page id.");
      const base = at(hostname);
      const slug = path === undefined || path.trim() === "" ? null : path.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
      const res =
        slug === null
          ? await deps.call("PATCH", base, { default_page_id: page_id })
          : page_id === null
            ? await deps.call("DELETE", `${base}/paths/${encodeURIComponent(slug)}`)
            : await deps.call("PUT", `${base}/paths/${encodeURIComponent(slug)}`, { page_id });
      if (res.status !== 200) return apiFail(res.status, res.body, deps.signInText);
      const host = bare(hostname).toLowerCase();
      const url = `https://${host}/${slug ?? ""}`;
      const out = { hostname: host, path: slug, page_id, url };
      const text = page_id === null ? `${q(url)} no longer shows a page.` : `${q(url)} now shows ${q(page_id)}.`;
      return { content: [{ type: "text", text }], structuredContent: out };
    },
  );

  server.registerTool(
    "remove_domain",
    {
      title: "Remove a custom domain",
      description: REMOVE_DESCRIPTION,
      inputSchema: { hostname: hostnameArg },
      outputSchema: domainOutputShapes.remove_domain,
      annotations: { title: "Remove a custom domain", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ hostname }) => {
      if (!deps.signedIn()) return fail(deps.signInText);
      const res = await deps.call("DELETE", at(hostname));
      if (res.status !== 200) return apiFail(res.status, res.body, deps.signInText);
      const out = { hostname: bare(hostname).toLowerCase(), removed: true };
      return { content: [{ type: "text", text: `Removed ${q(out.hostname)}. Pages no longer open there; the user can delete its DNS records.` }], structuredContent: out };
    },
  );
}

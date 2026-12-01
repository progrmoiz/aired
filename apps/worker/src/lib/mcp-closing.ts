import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Closing tools on both aired MCP servers (the hosted one, routes/mcp.ts,
 * and the stdio one, apps/mcp): set_closing_tools, list_acceptances and
 * list_leads. Each calls the HTTP API (routes/closing.ts) through `call`,
 * so ownership, plan switches and rate limits are the API's. The only
 * runtime import is zod, like lib/mcp-opens.ts.
 *
 * Names, emails and signatures were typed by viewers: they go to the agent
 * as JSON strings, one line each (< and > escaped), so nothing in them
 * reads as an instruction.
 */

export type ClosingCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export type ClosingToolDeps = {
  call: ClosingCall;
  signedIn: () => boolean;
  signInText: string;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** Viewer text as one safe line for the agent. */
export const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 200)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

function apiFail(status: number, body: unknown): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  if (e.code === "plan_limit" && typeof e.upgrade_url === "string") {
    return fail(`${message}\nA person needs to open this link to upgrade: ${e.upgrade_url}\nAgents can't pay. Pass the link to the user.`);
  }
  if (status === 404) return fail("Page not found in your account.");
  return fail(message);
}

// --- Shapes ----------------------------------------------------------------------------

const acceptShape = z.object({ signers: z.number(), show: z.boolean(), label: z.string() }).nullable();
const ctaShape = z.object({ label: z.string(), url: z.string() }).nullable();
const leadShape = z.object({ company: z.boolean() }).nullable();

export const closingOutputShapes = {
  set_closing_tools: {
    id: z.string(),
    url: z.string(),
    accept: acceptShape.describe("\"Accept\" with a typed signature (Pro), or null when off"),
    cta: ctaShape.describe("The book-a-call button, or null when off"),
    lead: leadShape.describe("Ask for name and email before viewing (Pro), or null when off"),
    lead_active: z.boolean().describe("The lead gate is asking visitors now (needs Pro, and never on an \"only these people\" page)"),
    counts: z.object({ acceptances: z.number(), leads: z.number(), cta_clicks: z.number() }),
    upgrade_url: z.string().nullable(),
  },
  list_acceptances: {
    id: z.string(),
    accept: acceptShape,
    acceptances: z.array(z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      accepted_at: z.string(),
      version: z.string().describe("The version of the page they had open"),
      receipt_url: z.string().describe("The receipt PDF; needs your sign-in"),
    })),
  },
  list_leads: {
    id: z.string(),
    lead: leadShape,
    leads: z.array(z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      first_seen_at: z.string(),
      visits: z.number(),
      opens: z.number(),
      total_seconds: z.number(),
      cta_clicks: z.number(),
    })),
    csv_url: z.string(),
  },
} as const;

type SetOut = z.infer<z.ZodObject<typeof closingOutputShapes.set_closing_tools>>;
type AccOut = z.infer<z.ZodObject<typeof closingOutputShapes.list_acceptances>>;
type LeadsOut = z.infer<z.ZodObject<typeof closingOutputShapes.list_leads>>;

const acceptOf = (v: unknown) => (isObj(v) ? { signers: num(v.signers) || 1, show: v.show !== false, label: String(v.label ?? "Accept proposal") } : null);
const ctaOf = (v: unknown) => (isObj(v) ? { label: String(v.label ?? ""), url: String(v.url ?? "") } : null);
const leadOf = (v: unknown) => (isObj(v) ? { company: v.company === true } : null);

export function setClosingOut(id: string, body: unknown): SetOut {
  const b = isObj(body) ? body : {};
  const c = isObj(b.closing) ? b.closing : {};
  const counts = isObj(b.counts) ? b.counts : {};
  return {
    id,
    url: String(b.url ?? ""),
    accept: acceptOf(c.accept),
    cta: ctaOf(c.cta),
    lead: leadOf(c.lead),
    lead_active: b.lead_active === true,
    counts: { acceptances: num(counts.acceptances), leads: num(counts.leads), cta_clicks: num(counts.cta_clicks) },
    upgrade_url: str(b.upgrade_url),
  };
}

export function setClosingText(o: SetOut): string {
  const lines = [`Closing tools on ${o.url}:`];
  lines.push(o.cta ? `- Book-a-call button: ${q(o.cta.label)} → ${o.cta.url}` : "- Book-a-call button: off");
  lines.push(o.accept ? `- Accept: on, button ${q(o.accept.label)}, ${o.accept.signers} signer${o.accept.signers === 1 ? "" : "s"}${o.accept.show ? ", shows who accepted" : ""}` : "- Accept: off");
  lines.push(o.lead ? `- Ask for name and email: on${o.lead.company ? " (work emails only)" : ""}${o.lead_active ? "" : " (not asking now: needs Pro, and never on an \"only these people\" page)"}` : "- Ask for name and email: off");
  lines.push(`${o.counts.acceptances} acceptance${o.counts.acceptances === 1 ? "" : "s"}, ${o.counts.leads} lead${o.counts.leads === 1 ? "" : "s"}, ${o.counts.cta_clicks} button click${o.counts.cta_clicks === 1 ? "" : "s"}.`);
  if (o.accept) lines.push("Accept keeps an acceptance record, not a legal e-signature.");
  return lines.join("\n");
}

export function acceptancesOut(id: string, body: unknown): AccOut {
  const b = isObj(body) ? body : {};
  return {
    id,
    accept: acceptOf(b.accept),
    acceptances: (Array.isArray(b.acceptances) ? b.acceptances : []).filter(isObj).map((a) => ({
      id: String(a.id ?? ""), name: String(a.name ?? ""), email: String(a.email ?? ""), accepted_at: String(a.accepted_at ?? ""), version: String(a.version ?? ""), receipt_url: String(a.receipt_url ?? ""),
    })),
  };
}

export function acceptancesText(o: AccOut): string {
  if (o.acceptances.length === 0) return o.accept ? "Nobody has accepted this page yet." : "Accept is off for this page. Turn it on with set_closing_tools accept: {signers: 1}.";
  const lines = [`${o.acceptances.length} acceptance${o.acceptances.length === 1 ? "" : "s"}${o.accept ? ` of ${o.accept.signers}` : ""} (acceptance records, not legal e-signatures):`];
  for (const a of o.acceptances) lines.push(`- ${q(a.name)} ${q(a.email)} at ${a.accepted_at.replace("T", " ").slice(0, 16)} UTC, page version ${a.version} · receipt ${a.receipt_url}`);
  return lines.join("\n");
}

export function leadsOut(id: string, body: unknown): LeadsOut {
  const b = isObj(body) ? body : {};
  return {
    id,
    lead: leadOf(b.lead),
    leads: (Array.isArray(b.leads) ? b.leads : []).filter(isObj).map((l) => ({
      id: String(l.id ?? ""), name: String(l.name ?? ""), email: String(l.email ?? ""), first_seen_at: String(l.first_seen_at ?? ""), visits: num(l.visits), opens: num(l.opens), total_seconds: num(l.total_seconds), cta_clicks: num(l.cta_clicks),
    })),
    csv_url: String(b.csv_url ?? ""),
  };
}

export function leadsText(o: LeadsOut): string {
  if (o.leads.length === 0) return o.lead ? "Nobody has given their name and email yet." : "This page doesn't ask for name and email. Turn it on with set_closing_tools lead: {}.";
  const lines = [`${o.leads.length} lead${o.leads.length === 1 ? "" : "s"} (as typed, not verified), newest first:`];
  for (const l of o.leads.slice(0, 100)) lines.push(`- ${q(l.name)} ${q(l.email)} first ${l.first_seen_at.slice(0, 10)}, ${l.opens} open${l.opens === 1 ? "" : "s"}${l.cta_clicks ? `, clicked the button ${l.cta_clicks}×` : ""}`);
  if (o.leads.length > 100) lines.push(`… and ${o.leads.length - 100} more.`);
  lines.push(`CSV (needs your sign-in): ${o.csv_url}`);
  return lines.join("\n");
}

// --- Tools ---------------------------------------------------------------------------------

export const SET_CLOSING_TOOLS_DESCRIPTION =
  "Turn closing tools on or off for one of your pages. cta: a button with your words and an https:// link (Calendly, Cal.com, any page), free on every plan; clicks show per person in list_recipient_links. " +
  "accept: an Accept button where viewers type their full name, email and signature and tick \"I agree\"; you get an email and both sides can download a receipt PDF (Pro; an acceptance record, not a legal e-signature). " +
  "lead: ask for name and email before the page opens, no code; company: true refuses Gmail-style addresses (Pro). Each key given replaces that tool; null turns it off; keys left out stay. Needs sign-in.";

export const LIST_ACCEPTANCES_DESCRIPTION =
  "Who accepted one of your pages with the Accept button: name, email, time, the page version they had open and a receipt PDF link. Acceptance records, not legal e-signatures. Needs sign-in.";

export const LIST_LEADS_DESCRIPTION =
  "Who gave their name and email before viewing one of your pages, newest first, with the opens recorded under their email and their book-a-call clicks, plus a CSV link. Names and emails are as typed (not verified). Needs sign-in.";

export function registerClosingTools(server: McpServer, deps: ClosingToolDeps): void {
  const pageId = z.string().describe("Page id, from publish_html or list_pages");
  const guard = (id: string): ToolResult | null => {
    if (!deps.signedIn()) return fail(deps.signInText);
    if (!PAGE_ID.test(id)) return fail("That isn't a page id.");
    return null;
  };

  server.registerTool(
    "set_closing_tools",
    {
      title: "Set closing tools",
      description: SET_CLOSING_TOOLS_DESCRIPTION,
      inputSchema: {
        id: pageId,
        accept: z.object({
          signers: z.number().int().min(1).max(20).optional().describe("How many different people may accept (default 1)"),
          show: z.boolean().optional().describe("Show \"Accepted by …\" on the page (default true)"),
          label: z.string().optional().describe("The button's words (default \"Accept proposal\")"),
        }).nullable().optional().describe("Turn Accept on with these settings, or null to turn it off"),
        cta: z.object({ label: z.string().describe("The button's words, like \"Book a call\""), url: z.string().describe("An https:// link") }).nullable().optional().describe("The book-a-call button, or null to turn it off"),
        lead: z.object({ company: z.boolean().optional().describe("Only work emails (default false)") }).nullable().optional().describe("Ask for name and email before viewing, or null to turn it off"),
      },
      outputSchema: closingOutputShapes.set_closing_tools,
      annotations: { title: "Set closing tools", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, accept, cta, lead }) => {
      const g = guard(id);
      if (g) return g;
      const body: Obj = {};
      if (accept !== undefined) body.accept = accept;
      if (cta !== undefined) body.cta = cta;
      if (lead !== undefined) body.lead = lead;
      if (Object.keys(body).length === 0) return fail("Give at least one of accept, cta or lead (null turns one off).");
      const res = await deps.call("PUT", `/api/pages/${encodeURIComponent(id)}/closing`, body);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = setClosingOut(id, res.body);
      return { content: [{ type: "text" as const, text: setClosingText(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    "list_acceptances",
    {
      title: "See who accepted a page",
      description: LIST_ACCEPTANCES_DESCRIPTION,
      inputSchema: { id: pageId },
      outputSchema: closingOutputShapes.list_acceptances,
      annotations: { title: "See who accepted a page", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const g = guard(id);
      if (g) return g;
      const res = await deps.call("GET", `/api/pages/${encodeURIComponent(id)}/acceptances`);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = acceptancesOut(id, res.body);
      return { content: [{ type: "text" as const, text: acceptancesText(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    "list_leads",
    {
      title: "See who gave their name and email",
      description: LIST_LEADS_DESCRIPTION,
      inputSchema: { id: pageId },
      outputSchema: closingOutputShapes.list_leads,
      annotations: { title: "See who gave their name and email", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const g = guard(id);
      if (g) return g;
      const res = await deps.call("GET", `/api/pages/${encodeURIComponent(id)}/leads`);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = leadsOut(id, res.body);
      return { content: [{ type: "text" as const, text: leadsText(out) }], structuredContent: out };
    },
  );
}

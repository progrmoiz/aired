import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * "See who opened it" on both aired MCP servers (the hosted one,
 * routes/mcp.ts, and the stdio one, apps/mcp): create_recipient_link and
 * list_recipient_links. Each calls the HTTP API (routes/opens.ts) through
 * `call`, so ownership, plan switches and rate limits are the API's. The
 * only runtime import is zod, like lib/mcp-sources.ts.
 *
 * Recipient names are the owner's words; emails are the confirmed addresses
 * of people on the page's list. Both go to the agent as JSON strings, one
 * line each, so nothing in them reads as an instruction.
 */

export type OpensCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export type OpensToolDeps = {
  call: OpensCall;
  signedIn: () => boolean;
  /** What to say when the caller isn't signed in. */
  signInText: string;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A name or email as one safe line for the text. */
const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

function apiFail(status: number, body: unknown): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  if (e.code === "plan_limit" && typeof e.upgrade_url === "string") {
    return fail(`${message}\nA person needs to open this link to upgrade: ${e.upgrade_url}\nAgents can't pay. Pass the link to the user.`);
  }
  if (status === 404) return fail("Page not found in your account (or the link isn't on it).");
  return fail(message);
}

// --- Shapes ------------------------------------------------------------------------

const slidesShape = z.array(z.object({ slide: z.number(), seconds: z.number() })).nullable().describe("Decks: seconds on each slide seen. null when the plan doesn't show slides");

const recipientShape = z.object({
  kind: z.enum(["link", "email", "typed"]).describe("A recipient link, a person on an \"only these people\" page (their confirmed email), or an email typed at the page's name-and-email form (not verified)"),
  name: z.string().describe("The link's name, or the email"),
  link_id: z.string().nullable(),
  url: z.string().nullable().describe("The recipient link to send them (null for an email recipient)"),
  revoked: z.boolean().describe("The link was turned off: it still opens the page but no longer counts"),
  opens: z.number(),
  visits: z.number().describe("Opens within 30 minutes of each other are one visit"),
  first_opened_at: z.string().nullable(),
  last_opened_at: z.string().nullable(),
  total_seconds: z.number().nullable().describe("Time with the page on screen; null when the plan doesn't show it"),
  slides: slidesShape,
});

export const opensOutputShapes = {
  create_recipient_link: {
    id: z.string().describe("The page"),
    link_id: z.string().describe("The link's id, for list_recipient_links"),
    name: z.string(),
    url: z.string().describe("The link to send this person. It opens the same page"),
    created_at: z.string(),
  },
  list_recipient_links: {
    id: z.string(),
    opens: z.number().describe("Opens in the last 90 days: page loads that ran in a real browser and stayed visible about 1.5 s (bots, link previews and the owner never count)"),
    visits: z.number(),
    first_opened_at: z.string().nullable(),
    last_opened_at: z.string().nullable(),
    total_seconds: z.number().nullable(),
    others: z.number().describe("Opens through the plain link (no recipient link or confirmed email)"),
    per_recipient: z.boolean().describe("Whether the plan shows who opened it. false: recipients is empty and upgrade_url says where a person can upgrade"),
    recipients: z.array(recipientShape).describe("Most recent first; links never opened come last"),
    alerts: z.array(z.object({ recipient: z.string().nullable(), mode: z.enum(["first", "every"]), digest: z.boolean() })).describe("\"Email me when it's opened\" settings (set them in the dashboard or with aired alerts)"),
    upgrade_url: z.string().nullable(),
  },
} as const;

type CreateOut = z.infer<z.ZodObject<typeof opensOutputShapes.create_recipient_link>>;
type ListOut = z.infer<z.ZodObject<typeof opensOutputShapes.list_recipient_links>>;

export function createLinkOut(pageId: string, body: unknown): CreateOut {
  const b = isObj(body) ? body : {};
  return { id: pageId, link_id: String(b.id ?? ""), name: String(b.name ?? ""), url: String(b.url ?? ""), created_at: String(b.created_at ?? "") };
}

/** GET /api/pages/:id/opens, for agents. */
export function listLinksOut(pageId: string, body: unknown): ListOut {
  const b = isObj(body) ? body : {};
  const totals = isObj(b.totals) ? b.totals : {};
  const plan = isObj(b.plan) ? b.plan : {};
  const links = new Map((Array.isArray(b.links) ? b.links : []).filter(isObj).map((l) => [String(l.id ?? ""), l]));
  const recipients = (Array.isArray(b.recipients) ? b.recipients : []).filter(isObj).map((r) => {
    const linkId = str(r.link_id);
    const slides = Array.isArray(r.slides) ? r.slides.filter(isObj).map((s) => ({ slide: num(s.slide) ?? 0, seconds: num(s.seconds) ?? 0 })) : null;
    return {
      kind: r.kind === "email" ? ("email" as const) : r.kind === "typed" ? ("typed" as const) : ("link" as const),
      name: String(r.name ?? ""),
      link_id: linkId,
      url: linkId !== null ? (str(links.get(linkId)?.url) ?? null) : null,
      revoked: r.revoked === true,
      opens: num(r.opens) ?? 0,
      visits: num(r.visits) ?? 0,
      first_opened_at: str(r.first_opened_at),
      last_opened_at: str(r.last_opened_at),
      total_seconds: num(r.total_seconds),
      slides,
    };
  });
  // Without per-recipient detail, the plan still lists the links themselves (they're the owner's).
  const plain = plan.per_recipient === true ? [] : [...links.values()].map((l) => ({
    kind: "link" as const, name: String(l.name ?? ""), link_id: str(l.id), url: str(l.url), revoked: l.revoked_at !== null && l.revoked_at !== undefined,
    opens: 0, visits: 0, first_opened_at: null, last_opened_at: null, total_seconds: null, slides: null,
  }));
  return {
    id: pageId,
    opens: num(totals.opens) ?? 0,
    visits: num(totals.visits) ?? 0,
    first_opened_at: str(totals.first_opened_at),
    last_opened_at: str(totals.last_opened_at),
    total_seconds: num(totals.total_seconds),
    others: num(isObj(totals.others) ? totals.others.opens : null) ?? 0,
    per_recipient: plan.per_recipient === true,
    recipients: plan.per_recipient === true ? recipients : plain,
    alerts: (Array.isArray(b.alerts) ? b.alerts : []).filter(isObj).map((a) => ({ recipient: str(a.recipient), mode: a.mode === "every" ? ("every" as const) : ("first" as const), digest: a.digest === true })),
    upgrade_url: str(b.upgrade_url),
  };
}

function ago(iso: string | null): string {
  if (iso === null) return "never";
  return iso.replace("T", " ").slice(0, 16) + " UTC";
}

function secs(s: number | null): string {
  if (s === null) return "";
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function listLinksText(o: ListOut): string {
  const lines = [
    `${o.opens} open${o.opens === 1 ? "" : "s"} (${o.visits} visit${o.visits === 1 ? "" : "s"}) in the last 90 days. First ${ago(o.first_opened_at)}, last ${ago(o.last_opened_at)}.` +
      (o.total_seconds !== null ? ` On screen ${secs(o.total_seconds)} in all.` : ""),
  ];
  if (o.others > 0) lines.push(`${o.others} through the plain link.`);
  if (!o.per_recipient) {
    lines.push("Who opened it (per recipient, visits, time and slides) is part of Pro." + (o.upgrade_url ? ` A person can upgrade at ${o.upgrade_url}` : ""));
  } else if (o.upgrade_url) {
    // Free: who and when on one recipient link per page; the rest is Pro.
    lines.push(`This plan shows who opened it and when, on 1 recipient link per page. More links, time on screen, slides and an email on every visit are Pro: a person can upgrade at ${o.upgrade_url}`);
  }
  if (o.recipients.length === 0) lines.push("No recipient links yet. create_recipient_link makes one per person.");
  for (const r of o.recipients) {
    const bits = [
      r.kind === "email" ? `email ${q(r.name)}` : r.kind === "typed" ? `typed email ${q(r.name)} (not verified)` : `link ${q(r.name)} (${r.link_id})${r.revoked ? " turned off" : ""}`,
      o.per_recipient ? (r.opens === 0 ? "not opened yet" : `${r.opens} open${r.opens === 1 ? "" : "s"}, ${r.visits} visit${r.visits === 1 ? "" : "s"}, last ${ago(r.last_opened_at)}${r.total_seconds !== null ? `, ${secs(r.total_seconds)}` : ""}`) : null,
      r.slides && r.slides.length > 0 ? `slides ${r.slides.map((s) => `${s.slide} (${s.seconds}s)`).join(", ")}` : null,
      r.url ? r.url : null,
    ].filter(Boolean);
    lines.push(`- ${bits.join(" · ")}`);
  }
  return lines.join("\n");
}

// --- Tools ---------------------------------------------------------------------------

export const CREATE_RECIPIENT_LINK_DESCRIPTION =
  "Make a named link to one of your pages for one person or company (like \"Acme – Sarah\"): it opens the same page, and opens through it are recorded under that name, " +
  "so list_recipient_links shows who opened it, when, how often, for how long and (decks) which slides. Send each person their own link. " +
  "Opens count only in a real browser after about 1.5 s on screen: link previews, bots and the owner never count. Needs sign-in; Free makes 1 per page, Pro as many as you need.";

export const LIST_RECIPIENT_LINKS_DESCRIPTION =
  "Who opened one of your pages: total opens and visits, then each recipient link (and, on an \"only these people\" page, each confirmed email) with opens, visits, " +
  "first and last open, time on screen and slides seen, as the plan allows. Last 90 days. Needs sign-in.";

export function registerOpensTools(server: McpServer, deps: OpensToolDeps): void {
  const pageId = z.string().describe("Page id, from publish_html or list_pages");
  const guard = (id: string): ToolResult | null => {
    if (!deps.signedIn()) return fail(deps.signInText);
    if (!PAGE_ID.test(id)) return fail("That isn't a page id.");
    return null;
  };

  server.registerTool(
    "create_recipient_link",
    {
      title: "Make a recipient link",
      description: CREATE_RECIPIENT_LINK_DESCRIPTION,
      inputSchema: { id: pageId, name: z.string().describe("Who it's for, 1 to 80 characters, like \"Acme – Sarah\"") },
      outputSchema: opensOutputShapes.create_recipient_link,
      annotations: { title: "Make a recipient link", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, name }) => {
      const g = guard(id);
      if (g) return g;
      const res = await deps.call("POST", `/api/pages/${encodeURIComponent(id)}/links`, { name });
      if (res.status !== 201) return apiFail(res.status, res.body);
      const out = createLinkOut(id, res.body);
      return {
        content: [{ type: "text" as const, text: `Recipient link for ${q(out.name)}: ${out.url}\nSend this one to them. Opens through it show up under that name in list_recipient_links.` }],
        structuredContent: out,
      };
    },
  );

  server.registerTool(
    "list_recipient_links",
    {
      title: "See who opened a page",
      description: LIST_RECIPIENT_LINKS_DESCRIPTION,
      inputSchema: { id: pageId },
      outputSchema: opensOutputShapes.list_recipient_links,
      annotations: { title: "See who opened a page", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const g = guard(id);
      if (g) return g;
      const res = await deps.call("GET", `/api/pages/${encodeURIComponent(id)}/opens`);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = listLinksOut(id, res.body);
      return { content: [{ type: "text" as const, text: listLinksText(out) }], structuredContent: out };
    },
  );
}

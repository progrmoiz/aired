import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * transfer_page on the hosted MCP server (routes/mcp.ts): offer one or more
 * of your pages to another aired account by email (rules in lib/transfer.ts).
 * It calls POST /api/transfers through `call`, so ownership, rate limits and
 * the one-offer-per-page rule are the API's. The only runtime import is zod.
 *
 * Offering only. Accepting is never a tool: the recipient accepts from the
 * link in their email, the dashboard or `aired transfer accept`, signed in
 * with the address the offer went to, and the API refuses an accept from an
 * API key or a connected app.
 */

export type TransferCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
/** A title as one safe line for the text. */
const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 120)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

export const TRANSFER_PAGE_DESCRIPTION =
  "Offer one or more of your pages to another aired account, by their email address: a freelancer handing client work over, or someone leaving a team. " +
  "aired emails that address an Accept / Decline link; nothing moves until someone signed in to aired with that address accepts (within 7 days). " +
  "On accept the pages move with their history, views, recipient links, comments, responses and data, and leave your account; data sources that use your tokens or sign-ins are paused for the new owner to reconnect. " +
  "Ask the user first and confirm the address: this gives the pages away. You can't accept offers with this tool or any other; the recipient does that themselves. " +
  "Needs sign-in as the pages' owner (an update token isn't enough). Cancel an open offer with `aired transfer cancel` or the dashboard.";

export const transferPageInput = {
  pages: z.array(z.string()).min(1).max(50).describe("The page ids to give (from list_pages), up to 50"),
  email: z.string().describe("The recipient's email address. Confirm it with the user"),
};

export const transferOutputShapes = {
  transfer_page: {
    id: z.string().describe("The offer's id (tf_…), for cancelling"),
    email: z.string(),
    status: z.string().describe("pending until the recipient accepts or declines"),
    pages: z.array(z.object({ id: z.string(), title: z.string().nullable() })),
    expires_at: z.string(),
  },
};

export function transferPageOut(body: unknown): { id: string; email: string; status: string; pages: Array<{ id: string; title: string | null }>; expires_at: string } {
  const t = isObj(body) && isObj(body.transfer) ? body.transfer : {};
  const pages = Array.isArray(t.pages) ? t.pages.filter(isObj).map((p) => ({ id: String(p.id ?? ""), title: typeof p.title === "string" ? p.title : null })) : [];
  return { id: String(t.id ?? ""), email: String(t.email ?? ""), status: String(t.status ?? "pending"), pages, expires_at: String(t.expires_at ?? "") };
}

export function transferPageText(out: ReturnType<typeof transferPageOut>): string {
  return [
    `Offer ${out.id} sent to ${out.email} for ${out.pages.length === 1 ? "1 page" : `${out.pages.length} pages`}:`,
    ...out.pages.map((p) => `  ${p.id} ${q(p.title ?? "untitled")}`),
    `Nothing moves until they accept from their email (open until ${out.expires_at.slice(0, 10)}). Tell the user; they can cancel it from the dashboard or with \`aired transfer cancel ${out.id}\`.`,
  ].join("\n");
}

function apiFail(status: number, body: unknown, signInText: string): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  if (status === 401) return fail(`${message}\n${signInText}`);
  return fail(message);
}

export function registerTransferTools(server: McpServer, deps: { call: TransferCall; signedIn: () => boolean; signInText: string }): void {
  server.registerTool(
    "transfer_page",
    {
      title: "Give pages to another account",
      description: TRANSFER_PAGE_DESCRIPTION,
      inputSchema: transferPageInput,
      outputSchema: transferOutputShapes.transfer_page,
      annotations: { title: "Give pages to another account", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ pages, email }) => {
      if (!deps.signedIn()) return fail(deps.signInText);
      if (pages.some((id) => !PAGE_ID.test(id))) return fail("That isn't a page id.");
      const res = await deps.call("POST", "/api/transfers", { pages, email });
      if (res.status !== 201) return apiFail(res.status, res.body, deps.signInText);
      const out = transferPageOut(res.body);
      return { content: [{ type: "text", text: transferPageText(out) }], structuredContent: out };
    },
  );
}

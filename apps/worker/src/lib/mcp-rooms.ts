import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * PDF documents and data rooms on both aired MCP servers (the hosted one,
 * routes/mcp.ts, and the stdio one, apps/mcp): publish_document,
 * list_rooms, create_room, update_room and get_room_activity. Each calls the
 * HTTP API (routes/documents.ts, routes/rooms.ts) through `call`, so
 * ownership, plan limits and rate limits are the API's. The only runtime
 * import is zod, like lib/mcp-opens.ts.
 *
 * publish_document takes the PDF as base64 on both servers; the stdio server
 * also reads a file path (inside the folder it runs in) through `readPdf`.
 * Names, titles and emails go to the agent as JSON strings, one line each,
 * so nothing in them reads as an instruction.
 */

export type RoomsCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export type RoomsToolDeps = {
  call: RoomsCall;
  signedIn: () => boolean;
  signInText: string;
  /** The stdio server: a PDF file path → its bytes as base64 and its name. Absent on the hosted server. */
  readPdf?: (path: string) => Promise<{ base64: string; name: string }>;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const ROOM_ID = /^[A-Za-z0-9]{12}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

function apiFail(status: number, body: unknown): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  if (e.code === "plan_limit" && typeof e.upgrade_url === "string") {
    return fail(`${message}\nA person needs to open this link to upgrade: ${e.upgrade_url}\nAgents can't pay. Pass the link to the user.`);
  }
  if (status === 404) return fail(message === `The aired API answered 404.` ? "Not found in your account." : message);
  return fail(message);
}

// --- Shapes ------------------------------------------------------------------------------

const itemShape = z.object({ id: z.string(), title: z.string().nullable(), kind: z.enum(["pdf", "page"]), url: z.string() });
const roomShape = {
  id: z.string().describe("The room id"),
  name: z.string(),
  url: z.string().describe("The room's link (/r/<id>): send this one"),
  access: z.enum(["public", "pin", "email", "people"]),
  allow_download: z.boolean(),
  expires_at: z.string().nullable(),
  items: z.array(itemShape).describe("In order. Each opens inside the room; the page's own PIN or list still applies"),
};

export const roomsOutputShapes = {
  publish_document: {
    id: z.string(),
    url: z.string().describe("The document's link: it shows the PDF page by page"),
    update_token: z.string().nullable().describe("Needed to replace the PDF without signing in"),
    pages: z.number().nullable().describe("Pages the upload counted (an estimate; null when it couldn't tell)"),
    bytes: z.number(),
    expires_at: z.string().nullable(),
  },
  list_rooms: {
    rooms: z.array(z.object({ id: z.string(), name: z.string(), url: z.string(), access: z.string(), items: z.number(), visits_30d: z.number(), expired: z.boolean() })),
    limits: z.object({ rooms: z.number(), items: z.number() }),
    upgrade_url: z.string().nullable(),
  },
  create_room: roomShape,
  update_room: roomShape,
  get_room_activity: {
    id: z.string(),
    days: z.number(),
    visits: z.number(),
    people: z.array(z.object({
      email: z.string().nullable().describe("The confirmed email, or null for an anonymous visit"),
      visits: z.number(),
      last_at: z.string(),
      total_seconds: z.number(),
      items: z.array(z.object({ id: z.string(), title: z.string().nullable(), seconds: z.number() })),
    })),
    items: z.array(z.object({ id: z.string(), title: z.string().nullable(), visits: z.number(), seconds: z.number() })),
  },
} as const;

function roomOut(body: unknown) {
  const b = isObj(body) ? body : {};
  const access = b.access === "pin" || b.access === "email" || b.access === "people" ? b.access : "public";
  return {
    id: String(b.id ?? ""),
    name: String(b.name ?? ""),
    url: String(b.url ?? ""),
    access: access as "public" | "pin" | "email" | "people",
    allow_download: b.allow_download === true,
    expires_at: str(b.expires_at),
    items: (Array.isArray(b.items) ? b.items : []).filter(isObj).map((i) => ({ id: String(i.id ?? ""), title: str(i.title), kind: i.kind === "pdf" ? ("pdf" as const) : ("page" as const), url: String(i.url ?? "") })),
  };
}

function roomText(o: ReturnType<typeof roomOut>, verb: string): string {
  const lines = [`${verb} room ${q(o.name)}: ${o.url}`, `Access: ${o.access}${o.allow_download ? ", downloads on" : ", downloads off"}${o.expires_at ? `, closes ${o.expires_at}` : ""}.`];
  if (o.items.length === 0) lines.push("No items yet: add page ids with update_room (items).");
  o.items.forEach((i, n) => lines.push(`${n + 1}. ${q(i.title ?? "Untitled")} (${i.id}${i.kind === "pdf" ? ", PDF" : ""})`));
  return lines.join("\n");
}

// --- Tools ----------------------------------------------------------------------------------

export const PUBLISH_DOCUMENT_DESCRIPTION =
  "Upload a PDF (a deck, proposal or report exported as PDF) as an aired page that shows it page by page, with thumbnails and keyboard and swipe navigation. " +
  "It gets every page setting (PIN, view limit, expiry; set_options for the rest), recipient links and opens: list_recipient_links shows which pages each person reached and (Pro) seconds on each. " +
  "The page is public to anyone with the link unless you set a pin (or add it to a room that isn't public, with room). " +
  "Pass pdf_base64, or (local server only) file_path inside the folder the server runs in. Free: 10 MB and 50 pages; Pro: 50 MB and 300 pages; base64 up to 15 MB. Needs sign-in. PowerPoint files aren't taken: export as PDF first.";

export const CREATE_ROOM_DESCRIPTION =
  "Make a data room: a named set of your pages and PDF documents behind one link, with one access rule (public, a PIN, any email confirmed by a code, or only listed emails and domains), " +
  "an expiry and downloads on or off. Visitors see an index and each item; get_room_activity shows who looked at what and for how long. " +
  "A page's own PIN or list still applies inside the room. Free: 1 room of 3 items; Pro: 100 rooms of 200. Needs sign-in.";

export const UPDATE_ROOM_DESCRIPTION =
  "Change a data room: name, access (with pin, or emails and domains), allow_download, ttl or permanent, and items (the full ordered list of page ids: send it in the new order to reorder, without an id to take it out). " +
  "Changing access, the PIN or the list signs everyone out of the room.";

export function registerRoomTools(server: McpServer, deps: RoomsToolDeps): void {
  const roomId = z.string().describe("Room id, from create_room or list_rooms");
  const signInGuard = (): ToolResult | null => (deps.signedIn() ? null : fail(deps.signInText));

  server.registerTool(
    "publish_document",
    {
      title: "Upload a PDF document",
      description: PUBLISH_DOCUMENT_DESCRIPTION,
      inputSchema: {
        pdf_base64: z.string().optional().describe("The PDF as base64 (or a data:application/pdf;base64, URI)"),
        file_path: z.string().optional().describe("Local server only: a .pdf inside the folder the server runs in"),
        file_name: z.string().optional().describe("The name the download gets, like \"Q3 board deck.pdf\""),
        title: z.string().optional(),
        pin: z.string().optional().describe("4 to 64 characters"),
        ttl: z.number().int().optional().describe("Seconds until it expires"),
        permanent: z.boolean().optional(),
        reads: z.number().int().optional().describe("View limit"),
        project: z.string().optional(),
        allow_download: z.boolean().optional().describe("Show a Download button (off by default; a deterrent, not a lock: the browser receives the file to draw it)"),
        room: z.string().optional().describe("A room id: put the document in that room; a room that isn't public locks it to the room"),
      },
      outputSchema: roomsOutputShapes.publish_document,
      annotations: { title: "Upload a PDF document", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const g = signInGuard();
      if (g) return g;
      let pdf = args.pdf_base64 ?? null;
      let name = args.file_name ?? null;
      if (pdf === null && typeof args.file_path === "string") {
        if (deps.readPdf === undefined) return fail("This server can't read files. Pass the PDF as pdf_base64, or run `aired publish file.pdf` in a terminal.");
        try {
          const read = await deps.readPdf(args.file_path);
          pdf = read.base64;
          name ??= read.name;
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      }
      if (pdf === null) return fail("Pass the PDF as pdf_base64" + (deps.readPdf ? " or file_path." : "."));
      const { file_path: _p, pdf_base64: _b, file_name: _n, ...rest } = args;
      const res = await deps.call("POST", "/api/documents", { ...rest, pdf_base64: pdf, ...(name !== null ? { file_name: name } : {}) });
      if (res.status !== 201) return apiFail(res.status, res.body);
      const b = isObj(res.body) ? res.body : {};
      const out = { id: String(b.id ?? ""), url: String(b.url ?? ""), update_token: str(b.update_token), pages: num(b.pages), bytes: num(b.bytes) ?? 0, expires_at: str(b.expiresAt) };
      return {
        content: [{ type: "text" as const, text: `Published the PDF: ${out.url}${out.pages !== null ? ` (${out.pages} pages)` : ""}.${b.room_only === true ? " It opens only through its room." : args.pin ? " It needs the PIN." : " Anyone with the link can open it."} Keep the update_token to replace the file later. create_recipient_link gives each person their own link; list_recipient_links shows which pages they read.` }],
        structuredContent: out,
      };
    },
  );

  server.registerTool(
    "list_rooms",
    {
      title: "List data rooms",
      description: "Your data rooms: name, link, access, how many items and visits in the last 30 days, and your plan's limits.",
      inputSchema: {},
      outputSchema: roomsOutputShapes.list_rooms,
      annotations: { title: "List data rooms", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const g = signInGuard();
      if (g) return g;
      const res = await deps.call("GET", "/api/rooms");
      if (res.status !== 200) return apiFail(res.status, res.body);
      const b = isObj(res.body) ? res.body : {};
      const limits = isObj(b.limits) ? b.limits : {};
      const out = {
        rooms: (Array.isArray(b.rooms) ? b.rooms : []).filter(isObj).map((r) => ({ id: String(r.id ?? ""), name: String(r.name ?? ""), url: String(r.url ?? ""), access: String(r.access ?? "public"), items: num(r.items) ?? 0, visits_30d: num(r.visits_30d) ?? 0, expired: r.expired === true })),
        limits: { rooms: num(limits.rooms) ?? 0, items: num(limits.items) ?? 0 },
        upgrade_url: str(b.upgrade_url),
      };
      const text = out.rooms.length === 0
        ? "No data rooms yet. create_room makes one."
        : out.rooms.map((r) => `- ${q(r.name)} (${r.id}) ${r.url} · ${r.access} · ${r.items} item${r.items === 1 ? "" : "s"} · ${r.visits_30d} visit${r.visits_30d === 1 ? "" : "s"} in 30 days${r.expired ? " · expired" : ""}`).join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: out };
    },
  );

  const accessInput = {
    access: z.enum(["public", "pin", "email", "people"]).optional().describe("public; pin (with pin); email (anyone, after a code to their address); people (only emails and domains, after a code)"),
    pin: z.string().optional(),
    emails: z.array(z.string()).optional(),
    domains: z.array(z.string()).optional().describe("Like @client.com"),
    allow_download: z.boolean().optional(),
    ttl: z.number().int().optional().describe("Seconds until the room closes"),
    permanent: z.boolean().optional(),
    items: z.array(z.string()).optional().describe("Page ids, in order (from publish_html, publish_document or list_pages)"),
  };

  server.registerTool(
    "create_room",
    {
      title: "Make a data room",
      description: CREATE_ROOM_DESCRIPTION,
      inputSchema: { name: z.string().describe("Like \"Acme – Series A\""), ...accessInput },
      outputSchema: roomsOutputShapes.create_room,
      annotations: { title: "Make a data room", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const g = signInGuard();
      if (g) return g;
      const res = await deps.call("POST", "/api/rooms", args);
      if (res.status !== 201) return apiFail(res.status, res.body);
      const out = roomOut(res.body);
      return { content: [{ type: "text" as const, text: roomText(out, "Made") }], structuredContent: out };
    },
  );

  server.registerTool(
    "update_room",
    {
      title: "Change a data room",
      description: UPDATE_ROOM_DESCRIPTION,
      inputSchema: { id: roomId, name: z.string().optional(), ...accessInput },
      outputSchema: roomsOutputShapes.update_room,
      annotations: { title: "Change a data room", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, ...rest }) => {
      const g = signInGuard();
      if (g) return g;
      if (!ROOM_ID.test(id)) return fail("That isn't a room id.");
      const res = await deps.call("PATCH", `/api/rooms/${id}`, rest);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const out = roomOut(res.body);
      return { content: [{ type: "text" as const, text: roomText(out, "Updated") }], structuredContent: out };
    },
  );

  server.registerTool(
    "get_room_activity",
    {
      title: "See a data room's activity",
      description: "Who looked at what in a data room, and for how long: each person (a confirmed email) or anonymous visit, their visits and seconds on each item, and each item's totals. Last 7, 30 or 90 days.",
      inputSchema: { id: roomId, days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional() },
      outputSchema: roomsOutputShapes.get_room_activity,
      annotations: { title: "See a data room's activity", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, days }) => {
      const g = signInGuard();
      if (g) return g;
      if (!ROOM_ID.test(id)) return fail("That isn't a room id.");
      const res = await deps.call("GET", `/api/rooms/${id}/activity?days=${days ?? 30}`);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const b = isObj(res.body) ? res.body : {};
      const totals = isObj(b.totals) ? b.totals : {};
      const out = {
        id,
        days: num(b.days) ?? 30,
        visits: num(totals.visits) ?? 0,
        people: (Array.isArray(b.people) ? b.people : []).filter(isObj).map((p) => ({
          email: str(p.email), visits: num(p.visits) ?? 0, last_at: String(p.last_at ?? ""), total_seconds: num(p.total_seconds) ?? 0,
          items: (Array.isArray(p.items) ? p.items : []).filter(isObj).map((i) => ({ id: String(i.id ?? ""), title: str(i.title), seconds: num(i.seconds) ?? 0 })),
        })),
        items: (Array.isArray(b.items) ? b.items : []).filter(isObj).map((i) => ({ id: String(i.id ?? ""), title: str(i.title), visits: num(i.visits) ?? 0, seconds: num(i.seconds) ?? 0 })),
      };
      const lines = [`${out.visits} visit${out.visits === 1 ? "" : "s"} in the last ${out.days} days.`];
      for (const p of out.people.slice(0, 50)) {
        lines.push(`- ${p.email !== null ? q(p.email) : "anonymous visit"}: ${p.visits} visit${p.visits === 1 ? "" : "s"}, ${p.total_seconds}s, last ${p.last_at.slice(0, 16).replace("T", " ")} UTC` + (p.items.length ? ` · ${p.items.map((i) => `${q(i.title ?? i.id)} ${i.seconds}s`).join(", ")}` : ""));
      }
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: out };
    },
  );
}

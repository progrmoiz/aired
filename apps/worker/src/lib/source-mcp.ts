/**
 * The `mcp` data source: aired, as the page's owner, calls one tool on a
 * remote MCP server and the tool's answer becomes the dataset's rows.
 *
 * Transport: Streamable HTTP (MCP 2025-03-26 and later). Each request is a
 * JSON-RPC POST through safeFetch (lib/source-net.ts): https only, public
 * hosts only (checked by DNS too), never aired itself, a byte cap over the
 * whole run and a deadline. POSTs never follow redirects. The answer is
 * JSON or an event stream; a stream is read only until the reply to our
 * request arrives. The older HTTP+SSE transport (2024-11-05) isn't spoken:
 * such a server gets a clear error.
 *
 * One run is one short session: initialize, notifications/initialized,
 * tools/list (until the tool is found), tools/call, then the session is
 * closed. At most MCP_MAX_REQUESTS requests and MCP_SESSION_MS.
 *
 * Read-only, every run: the tool's annotations are read again from
 * tools/list before it is called (readOnlyVerdict):
 *   readOnlyHint true (and not destructive)  → called
 *   destructiveHint true, or readOnlyHint false → refused ("not_read_only";
 *     the runner pauses the source)
 *   no readOnlyHint                           → only with the owner's
 *     confirmation (config.confirm_read_only), else refused
 * Never a tool aired can't find in the list.
 *
 * Auth comes from an McpAuth: a token or custom headers saved with the
 * source (bound to the server's origin), or an OAuth connection
 * (lib/source-connections.ts), which can refresh once after a 401.
 *
 * No runtime imports beyond source-net, the limits and table-file, so
 * tests load it directly.
 */

import { plainText, safeFetch, SourceFetchError, type SafeFetchOptions } from "./source-net.ts";
import { MCP_MAX_REQUESTS, MCP_SESSION_MS, MCP_TOOL_PAGES, MCP_TOOLS_LISTED } from "./source-limits.ts";
import { csvToRows } from "./table-file.ts";

/** The protocol version aired asks for; the server's answer is used after initialize. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
const KNOWN_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

/** How the run signs in to the server. */
export type McpAuth = {
  /** The headers each request carries (Authorization, or the owner's custom ones). */
  headers: () => Promise<Record<string, string>>;
  /** After a 401: get a new access token. True when there is one to retry with. */
  refresh?: () => Promise<boolean>;
  /** True when this is an OAuth connection (a 401 means "reconnect"). */
  oauth?: boolean;
};

export const noAuth: McpAuth = { headers: async () => ({}) };

/** A token saved with the source: Authorization: Bearer, or the owner's own headers. */
export function staticAuth(secrets: Record<string, string>): McpAuth {
  return {
    headers: async () => {
      const h: Record<string, string> = {};
      if (secrets.token) h.Authorization = `Bearer ${secrets.token}`;
      for (const [k, v] of Object.entries(secrets)) if (k.startsWith("header:")) h[k.slice(7)] = v;
      return h;
    },
  };
}

export type ToolAnnotations = { title?: unknown; readOnlyHint?: unknown; destructiveHint?: unknown; idempotentHint?: unknown; openWorldHint?: unknown };
export type McpTool = { name: string; title?: string; description?: string; inputSchema?: unknown; outputSchema?: unknown; annotations?: ToolAnnotations };

export type ReadOnlyVerdict =
  | { ok: true; basis: "annotated" | "confirmed" }
  | { ok: false; reason: "destructive" | "writes" | "unconfirmed"; message: string };

/**
 * Whether a tool may be called on a schedule. Hints must be real booleans:
 * anything else counts against the tool. The four cases are in the module
 * comment.
 */
export function readOnlyVerdict(tool: Pick<McpTool, "name" | "annotations">, confirmed: boolean): ReadOnlyVerdict {
  const a = typeof tool.annotations === "object" && tool.annotations !== null && !Array.isArray(tool.annotations) ? tool.annotations : {};
  const name = tool.name;
  if (a.destructiveHint !== undefined && a.destructiveHint !== false) {
    return { ok: false, reason: "destructive", message: `The server marks ${name} as destructive, so aired won't call it.` };
  }
  if (a.readOnlyHint !== undefined && a.readOnlyHint !== true) {
    return { ok: false, reason: "writes", message: `The server says ${name} isn't read-only, so aired won't call it on a schedule.` };
  }
  if (a.readOnlyHint === true) return { ok: true, basis: "annotated" };
  if (confirmed) return { ok: true, basis: "confirmed" };
  return { ok: false, reason: "unconfirmed", message: `The server doesn't say whether ${name} only reads. If it does, confirm it (confirm_read_only: true, or --confirm-read-only).` };
}

/** read_only as the API shows it in a tool listing. */
export function readOnlyLabel(tool: Pick<McpTool, "name" | "annotations">): "yes" | "no" | "unknown" {
  const v = readOnlyVerdict(tool, false);
  if (v.ok) return "yes";
  return v.reason === "unconfirmed" ? "unknown" : "no";
}

// --- Event streams ---------------------------------------------------------------

export type SseEvent = { event: string; data: string };

/** The complete events in an event stream's text (an unfinished last one is left out). */
export function parseSse(text: string): SseEvent[] {
  const out: SseEvent[] = [];
  const norm = text.replace(/\r\n?/g, "\n");
  const blocks = norm.split("\n\n");
  blocks.pop(); // not ended by a blank line yet
  for (const block of blocks) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line === "" || line.startsWith(":")) continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length > 0) out.push({ event, data: data.join("\n") });
  }
  return out;
}

type RpcReply = { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

function replyFor(messages: unknown, id: number): RpcReply | null {
  const list = Array.isArray(messages) ? messages : [messages];
  for (const m of list) {
    if (typeof m === "object" && m !== null && (m as RpcReply).id === id && ("result" in m || "error" in m)) return m as RpcReply;
  }
  return null;
}

/** One event (or the unfinished end of a stream) without a blank line may be at most this long. */
export const MCP_EVENT_MAX_CHARS = 1024 * 1024;

/**
 * The end of the last complete event in `s` that starts at or after `from`
 * (a blank line: LF LF, or CRLF CRLF whose middle is LF CR LF), or -1.
 * Searches forward from `from`, so text already searched isn't searched again.
 */
function lastEventEnd(s: string, from: number): number {
  let end = -1;
  for (let i = s.indexOf("\n\n", from); i >= 0; i = s.indexOf("\n\n", i + 1)) end = Math.max(end, i + 2);
  for (let i = s.indexOf("\n\r\n", from); i >= 0; i = s.indexOf("\n\r\n", i + 1)) end = Math.max(end, i + 3);
  return end;
}

/**
 * A stop check for safeFetch: true once a complete event carries the reply
 * to `id`. Linear in the stream's length: it keeps only the unfinished event,
 * as a list of chunks, and looks for a blank line in each new chunk (plus 2
 * characters back, for one split across chunks). The chunks are joined only
 * once an event is complete: searching one growing string made the engine
 * flatten all of it for every chunk, which is quadratic. An event over
 * MCP_EVENT_MAX_CHARS fails.
 */
export function streamStop(id: number): (chunk: string) => boolean {
  let parts: string[] = [];
  let length = 0;
  let tail = ""; // the unfinished event's last 2 characters
  return (chunk) => {
    const probe = tail + chunk;
    const end = lastEventEnd(probe, 0);
    if (end < 0) {
      parts.push(chunk);
      length += chunk.length;
      tail = probe.slice(-2);
      if (length > MCP_EVENT_MAX_CHARS) throw new SourceFetchError("http_error", "The MCP server sent an event over 1 MB.");
      return false;
    }
    const pending = parts.join("") + chunk;
    const cut = length - tail.length + end;
    const complete = pending.slice(0, cut);
    const rest = pending.slice(cut);
    parts = [rest];
    length = rest.length;
    tail = rest.slice(-2);
    for (const ev of parseSse(complete)) {
      try {
        if (replyFor(JSON.parse(ev.data), id) !== null) return true;
      } catch {
        // not JSON: someone else's event
      }
    }
    return false;
  };
}

// --- The client ---------------------------------------------------------------------

export type McpContext = SafeFetchOptions & {
  /** Bytes left for the run; each request takes from it. */
  bytesLeft: { n: number };
};

/** A short session with one MCP server, as one run uses it. */
export class McpClient {
  private sessionId: string | null = null;
  private version: string = MCP_PROTOCOL_VERSION;
  private nextId = 1;
  requests = 0;
  private readonly deadline: number;
  private readonly server: string;
  private readonly auth: McpAuth;
  private readonly ctx: McpContext;

  constructor(server: string, auth: McpAuth, ctx: McpContext, now: number = Date.now()) {
    this.server = server;
    this.auth = auth;
    this.ctx = ctx;
    this.deadline = Math.min(ctx.deadline, now + MCP_SESSION_MS);
  }

  private async post(body: unknown, id: number | null, retried = false): Promise<{ status: number; reply: RpcReply | null }> {
    if (this.requests >= MCP_MAX_REQUESTS) throw new SourceFetchError("http_error", `Stopped after ${MCP_MAX_REQUESTS} requests to the MCP server.`);
    this.requests++;
    const headers: Record<string, string> = {
      ...(await this.auth.headers()),
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "User-Agent": "aired-data-sources",
    };
    if (this.sessionId !== null) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.requests > 1) headers["MCP-Protocol-Version"] = this.version;
    let res;
    try {
      res = await safeFetch(
        this.server,
        { method: "POST", headers, body: JSON.stringify(body) },
        { ...this.ctx, deadline: this.deadline, maxBytes: this.ctx.bytesLeft.n, ...(id !== null ? { stopWhen: streamStop(id) } : {}) },
      );
    } catch (err) {
      if (err instanceof SourceFetchError && err.status === 401) {
        if (!retried && this.auth.refresh !== undefined && (await this.auth.refresh())) return this.post(body, id, true);
        if (this.auth.oauth) throw new SourceFetchError("reconnect", "The MCP server's sign-in has expired or was revoked. Reconnect it.", 401);
        throw new SourceFetchError("auth_required", "The MCP server needs sign-in: connect it with OAuth, or send a token.", 401, err.challenge);
      }
      if (err instanceof SourceFetchError && (err.status === 405 || (err.status === 404 && this.sessionId === null)) && id !== null && this.requests === 1) {
        throw new SourceFetchError("http_error", "This address doesn't answer MCP over Streamable HTTP (POST). aired doesn't speak the older SSE transport: use the server's Streamable HTTP address (often ending in /mcp).", err.status);
      }
      throw err;
    }
    this.ctx.bytesLeft.n -= res.bytes;
    const session = res.headers.get("Mcp-Session-Id");
    if (session !== null && this.sessionId === null && /^[\x21-\x7e]{1,200}$/.test(session)) this.sessionId = session;
    if (id === null) return { status: res.status, reply: null };
    const type = res.headers.get("Content-Type") ?? "";
    let reply: RpcReply | null = null;
    if (/text\/event-stream/i.test(type)) {
      for (const ev of parseSse(res.text + "\n\n")) {
        try {
          reply = replyFor(JSON.parse(ev.data), id);
        } catch {
          continue;
        }
        if (reply !== null) break;
      }
    } else {
      try {
        reply = replyFor(JSON.parse(res.text), id);
      } catch {
        throw new SourceFetchError("http_error", "The MCP server's answer wasn't JSON-RPC.");
      }
    }
    if (reply === null) throw new SourceFetchError("http_error", "The MCP server didn't answer the request.");
    return { status: res.status, reply };
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const { reply } = await this.post({ jsonrpc: "2.0", id, method, params }, id);
    if (reply!.error !== undefined) {
      const msg = typeof reply!.error?.message === "string" ? plainText(reply!.error.message).trim().slice(0, 300) : "an error";
      throw new SourceFetchError("http_error", `The MCP server answered ${method} with: ${msg}`);
    }
    return reply!.result;
  }

  async initialize(): Promise<{ name: string | null; version: string }> {
    const r = (await this.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aired", version: "1.0.0" } })) as {
      protocolVersion?: unknown;
      serverInfo?: { name?: unknown };
    } | null;
    if (typeof r?.protocolVersion === "string" && KNOWN_VERSIONS.has(r.protocolVersion)) this.version = r.protocolVersion;
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
    return { name: typeof r?.serverInfo?.name === "string" ? r.serverInfo.name.slice(0, 100) : null, version: this.version };
  }

  /**
   * The server's tools, every page up to maxPages (also when looking for one
   * tool, so a second tool by the same name on a later page is seen).
   */
  async listTools(want: string | null, maxPages = MCP_TOOL_PAGES): Promise<{ tools: McpTool[]; more: boolean }> {
    const tools: McpTool[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const r = (await this.request("tools/list", cursor ? { cursor } : {})) as { tools?: unknown; nextCursor?: unknown } | null;
      for (const t of Array.isArray(r?.tools) ? r.tools : []) {
        if (typeof t === "object" && t !== null && typeof (t as McpTool).name === "string") tools.push(t as McpTool);
      }
      cursor = typeof r?.nextCursor === "string" && r.nextCursor !== "" ? r.nextCursor : null;
      if (cursor === null || (want === null && tools.length >= MCP_TOOLS_LISTED)) break;
    }
    return { tools, more: cursor !== null };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.request("tools/call", { name, arguments: args });
  }

  /** Ends the session (best effort; a server may not support it). */
  async close(): Promise<void> {
    if (this.sessionId === null || this.requests >= MCP_MAX_REQUESTS || Date.now() >= this.deadline) return;
    this.requests++;
    try {
      const headers: Record<string, string> = { ...(await this.auth.headers()), "Mcp-Session-Id": this.sessionId, "MCP-Protocol-Version": this.version, "User-Agent": "aired-data-sources" };
      await safeFetch(this.server, { method: "DELETE", headers }, { ...this.ctx, deadline: Math.min(this.deadline, Date.now() + 2000), maxBytes: Math.min(this.ctx.bytesLeft.n, 16 * 1024) });
    } catch {
      // closing is a courtesy
    }
  }
}

// --- Results as rows ------------------------------------------------------------------

export type ResultMode = "auto" | "structured" | "json" | "csv";
export const RESULT_MODES: readonly ResultMode[] = ["auto", "structured", "json", "csv"];

type CallResult = { content?: unknown; structuredContent?: unknown; isError?: unknown };

function firstText(r: CallResult): string | null {
  for (const c of Array.isArray(r.content) ? r.content : []) {
    if (typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string") return (c as { text: string }).text;
  }
  return null;
}

/**
 * A list wrapped in an object with one list in it ({ issues: [...] }, the
 * shape structuredContent must have) as that list, unless the owner picked
 * the rows with transform.root.
 */
function unwrap(data: unknown, rootSet: boolean): { data: unknown; note?: string } {
  if (rootSet || typeof data !== "object" || data === null || Array.isArray(data)) return { data };
  const lists = Object.entries(data).filter(([, v]) => Array.isArray(v));
  if (lists.length !== 1) return { data };
  return { data: lists[0]![1], note: `Rows from "${lists[0]![0]}".` };
}

/** A tools/call result as the transform's input, by the source's result mode. */
export function resultData(result: unknown, mode: ResultMode, opts: { maxRows: number; rootSet: boolean }): { data: unknown; note?: string } {
  if (typeof result !== "object" || result === null) throw new SourceFetchError("http_error", "The tool's answer was empty.");
  const r = result as CallResult;
  if (r.isError === true) {
    const why = plainText(firstText(r) ?? "no details").replace(/\s+/g, " ").trim().slice(0, 300);
    throw new SourceFetchError("tool_error", `The tool answered with an error: ${why}`);
  }
  const structured = typeof r.structuredContent === "object" && r.structuredContent !== null ? r.structuredContent : null;
  if (mode === "structured" || (mode === "auto" && structured !== null)) {
    if (structured === null) throw new SourceFetchError("http_error", "The tool's answer has no structuredContent. Use result json or csv to read its text.");
    return unwrap(structured, opts.rootSet);
  }
  const text = firstText(r);
  if (text === null) throw new SourceFetchError("http_error", "The tool's answer has no text to read rows from.");
  const t = text.trimStart();
  if (mode === "json" || (mode === "auto" && (t.startsWith("{") || t.startsWith("[")))) {
    try {
      return unwrap(JSON.parse(text), opts.rootSet);
    } catch {
      if (mode === "json") throw new SourceFetchError("http_error", "The tool's text isn't JSON. Try result csv.");
    }
  }
  const rows = csvToRows(text, opts.maxRows + 1);
  if (rows.length > opts.maxRows) return { data: rows.slice(0, opts.maxRows), note: `Read the first ${opts.maxRows} rows; the answer has more.` };
  return { data: rows };
}

export type McpRunConfig = { server: string; tool: string; arguments: Record<string, unknown>; result: ResultMode; confirmReadOnly: boolean };

/**
 * One run: open a session, find the tool and check it's read-only, call it,
 * close. The verdict's basis comes back so the run can say how it knew.
 */
export async function runMcpTool(
  cfg: McpRunConfig,
  auth: McpAuth,
  ctx: McpContext & { maxRows: number; rootSet: boolean },
): Promise<{ data: unknown; note?: string; basis: "annotated" | "confirmed" }> {
  const client = new McpClient(cfg.server, auth, ctx);
  try {
    await client.initialize();
    const { tools } = await client.listTools(cfg.tool);
    const named = tools.filter((t) => t.name === cfg.tool);
    if (named.length === 0) throw new SourceFetchError("not_read_only", `The server has no tool named ${cfg.tool} (any more).`);
    // Two tools by one name: aired can't tell which annotations belong to the one tools/call would run.
    if (named.length > 1) throw new SourceFetchError("not_read_only", `The server lists more than one tool named ${cfg.tool}, so aired can't tell which one it would call.`);
    const tool = named[0]!;
    const verdict = readOnlyVerdict(tool, cfg.confirmReadOnly);
    if (!verdict.ok) throw new SourceFetchError("not_read_only", verdict.message);
    const result = await client.callTool(cfg.tool, cfg.arguments);
    const out = resultData(result, cfg.result, ctx);
    return { ...out, basis: verdict.basis };
  } finally {
    await client.close();
  }
}

/** A server's tools for the owner to choose from, each with its read-only status. */
export async function listMcpTools(server: string, auth: McpAuth, ctx: McpContext): Promise<{ server: string | null; tools: Array<McpTool & { read_only: "yes" | "no" | "unknown" }>; more: boolean }> {
  const client = new McpClient(server, auth, ctx);
  try {
    const info = await client.initialize();
    const { tools, more } = await client.listTools(null);
    return { server: info.name, tools: tools.slice(0, MCP_TOOLS_LISTED).map((t) => ({ ...t, read_only: readOnlyLabel(t) })), more };
  } finally {
    await client.close();
  }
}

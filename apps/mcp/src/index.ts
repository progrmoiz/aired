import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, statSync, accessSync, constants, realpathSync } from "node:fs";
import { readFile, access } from "node:fs/promises";
import { join, dirname, relative, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AUTH_HEADER, CSRF_HEADER } from "@aired/core";
import { readCliSession, readCliWorkspace } from "./session.js";
import {
  EXPORT_PDF_DESCRIPTION,
  EXPORT_PAGE_DESCRIPTION,
  exportPageInput,
  exportPageOut,
  exportPageText,
  exportPdfInput,
  exportPdfOut,
  exportPdfText,
  CHECK_DESCRIPTION,
  checkContent,
  checkInput,
  checkOut,
  FEEDBACK_DESCRIPTION,
  RESPONSES_DESCRIPTION,
  UPDATE_DATA_DESCRIPTION,
  changesPageSettings,
  collectPatchBody,
  responsesInput,
  responsesOut,
  responsesText,
  updateDataInput,
  updateDataOut,
  updateDataText,
  feedbackInput,
  feedbackOut,
  outputShapes,
  brandOut,
  getPageOut,
  getPageText,
  pageText,
  patchBody,
  publishOut,
  setOptionsInput,
  setOptionsOut,
  LIST_VERSIONS_DESCRIPTION,
  MESSAGE_INPUT,
  RESTORE_VERSION_DESCRIPTION,
  DUPLICATE_DESCRIPTION,
  duplicateInput,
  duplicateOut,
  duplicateText,
  listVersionsInput,
  restoreOut,
  restoreText,
  restoreVersionInput,
  versionsOut,
  versionsText,
  DIFF_VERSIONS_DESCRIPTION,
  diffVersionsInput,
  diffPair,
  diffOut,
  diffText,
  COMMENT_THREAD_ID,
  DELETE_COMMENT_DESCRIPTION,
  deleteCommentInput,
  LIST_COMMENTS_DESCRIPTION,
  REPLY_COMMENT_DESCRIPTION,
  RESOLVE_COMMENT_DESCRIPTION,
  commentThreadOut,
  commentThreadText,
  listCommentsInput,
  listCommentsOut,
  listCommentsText,
  replyCommentInput,
  resolveCommentInput,
  anonKeepLine,
} from "../../worker/src/lib/mcp-shapes.ts";
import { registerPrompts, registerResources } from "../../worker/src/lib/mcp-extras.ts";
import { registerWorkspaceTools, WORKSPACE_INPUT, workspaceHeaders } from "../../worker/src/lib/mcp-workspaces.ts";
import {
  EXPORT_PAGE_DATA_DESCRIPTION,
  QUERY_PAGE_DATA_DESCRIPTION,
  SET_DB_RULES_DESCRIPTION,
  WRITE_PAGE_DATA_DESCRIPTION,
  dbOutputShapes,
  exportPageDataInput,
  exportPageDataOut,
  exportPageDataText,
  queryPageDataInput,
  queryPageDataOut,
  queryPageDataText,
  setDbRulesInput,
  setDbRulesOut,
  setDbRulesText,
  writePageDataCall,
  writePageDataInput,
  writePageDataOut,
  writePageDataText,
} from "../../worker/src/lib/mcp-db-shapes.ts";
import { carded, cardTitle, cardToolMeta, registerCard, withCard } from "../../worker/src/lib/mcp-card.ts";
import { BRAND_INPUT, CONTENT_INPUT, GET_PAGE_DESCRIPTION, getPageInput, MISSING_CONTENT, registerTemplateTool } from "../../worker/src/lib/mcp-templates.ts";
import { registerBrandTools } from "../../worker/src/lib/mcp-brand.ts";
import { registerDesignVersionTools } from "../../worker/src/lib/mcp-ds-versions.ts";
import { registerSourceTools } from "../../worker/src/lib/mcp-sources.ts";
import { registerOpensTools } from "../../worker/src/lib/mcp-opens.ts";
import { registerSiteTool } from "../../worker/src/lib/mcp-site.ts";
import { registerRoomTools } from "../../worker/src/lib/mcp-rooms.ts";
import { registerDomainTools } from "../../worker/src/lib/mcp-domains.ts";
import { registerClosingTools } from "../../worker/src/lib/mcp-closing.ts";
import { registerAlertsTools } from "../../worker/src/lib/mcp-alerts.ts";
// The aired skills, bundled as text (esbuild/tsup loader for .md).
import { SKILL_FILES } from "../../worker/src/lib/skill-files.ts";

declare const __AIRED_VERSION__: string | undefined;
// The OS family, so aired.sh can count publishes by OS (worker lib/publish-source.ts).
const USER_AGENT = `aired-mcp/${typeof __AIRED_VERSION__ === "string" ? __AIRED_VERSION__ : "dev"} (${process.platform})`;

const DEFAULT_API_URL = "https://aired.sh";

type PackToString = (
  baseDir: string,
  inputHtml: string,
  fs: {
    exists(path: string): Promise<boolean>;
    readFileText(path: string): Promise<string>;
    readFileDataUri(path: string): Promise<string>;
  },
) => Promise<string>;

interface PublishResult {
  id: string;
  url: string;
  update_token: string;
  expiresAt: string | null;
  claim_url?: string;
  upgrade?: { url?: string };
  kind?: string;
  slides?: number;
  presenter_url?: string;
}

const apiBase = () => process.env["AIRED_API_URL"] ?? DEFAULT_API_URL;

/**
 * AIRED_API_KEY, or undefined when it's unset or blank. The Claude Desktop
 * extension (aired.mcpb) always sets it from an optional field, so a blank
 * value, or the unfilled `${user_config.api_key}` placeholder some app
 * versions pass, means "no key", not a wrong one.
 */
function apiKeyEnv(): string | undefined {
  const raw = process.env["AIRED_API_KEY"];
  if (raw === undefined || raw.trim() === "" || raw.trim().startsWith("${user_config.")) return undefined;
  return raw;
}

/**
 * Who the call is from: the aired CLI's sign-in (`aired login`) and, if set,
 * AIRED_API_KEY (CI, agents). A set-but-wrong key is an error, never a quiet
 * anonymous call.
 */
function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  // Attach the CLI session if signed in, so the page is owned by the account
  // (authenticated publishes default to permanent rather than a 7-day expiry).
  const jwt = readCliSession(apiBase());
  if (jwt !== null) {
    headers[AUTH_HEADER] = jwt;
    headers[CSRF_HEADER] = "1";
  }
  const rawKey = apiKeyEnv();
  if (rawKey !== undefined) {
    const apiKey = rawKey.trim().replace(/^bearer\s+/i, "");
    if (!apiKey.startsWith("aired_sk_")) {
      throw new Error("AIRED_API_KEY must be an aired API key starting with aired_sk_ (or unset it to publish anonymously).");
    }
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  // The workspace `aired workspace use` picked (or AIRED_WORKSPACE). An API
  // key acts in its own workspace, so the stored pick isn't sent with one.
  const ws = rawKey !== undefined && (process.env["AIRED_WORKSPACE"] ?? "").trim() === "" ? null : readCliWorkspace();
  if (ws !== null) headers["X-Aired-Workspace"] = ws;
  return headers;
}

/**
 * An API error's message and code, from either shape: `{ error: { code, message } }`,
 * or the flat `{ error: "<message>", code }` older servers answer.
 */
function apiErrorOf(body: unknown): { message: string | null; code: string | null; upgradeUrl: string | null } {
  if (typeof body !== "object" || body === null) return { message: null, code: null, upgradeUrl: null };
  const b = body as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  if (typeof b["error"] === "object" && b["error"] !== null) {
    const e = b["error"] as Record<string, unknown>;
    return { message: text(e["message"]), code: text(e["code"]), upgradeUrl: text(e["upgrade_url"]) };
  }
  return { message: text(b["error"]), code: text(b["code"]), upgradeUrl: text(b["upgrade_url"]) };
}

/**
 * An API error as the tool's message. A plan limit carries the link a
 * person opens to upgrade (agents can't pay); "sign in first" (a PIN or no
 * expiry without an account) says how this server gets an account.
 */
function errorText(status: number, body: unknown): string {
  const e = apiErrorOf(body);
  const message = e.message ?? `aired answered ${status}`;
  if (status === 429) return `Rate limited: ${message}`;
  if (e.code === "plan_limit" && e.upgradeUrl !== null) return `${message} A person needs to open this link to upgrade: ${e.upgradeUrl}`;
  if (e.code === "sign_in_required") return `${message} The person runs \`npx aired login\` (or sets AIRED_API_KEY), then this server publishes as them.`;
  return message;
}

/** Waits between publish retries: 1 s, then 3 s. */
const RETRY_DELAYS_MS = [1000, 3000];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The AI tool using this server, as it named itself when it connected ("claude-code"), so aired can count which tools publish. The name only. */
function agentHeader(): Record<string, string> {
  const name = server.server.getClientVersion()?.name ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name) ? { "X-Aired-Agent": name } : {};
}

/**
 * One aired API call. Throws with the API's error message on a non-2xx answer.
 * With `retry` (publishes, which send an Idempotency-Key), a dropped
 * connection, a 502/503/504 or a 409 for the same key still running is
 * tried again with the same key and body, so a retry can't make a second page.
 */
async function api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, retry = false): Promise<T> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    ...agentHeader(),
    ...authHeaders(),
    ...extra,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const sent = body !== undefined ? JSON.stringify(body) : undefined;
  let resp: Response;
  let parsed: unknown = null;
  for (let attempt = 0; ; attempt++) {
    const last = !retry || attempt >= RETRY_DELAYS_MS.length;
    try {
      resp = await fetch(`${apiBase()}${path}`, { method, headers, ...(sent !== undefined ? { body: sent } : {}) });
    } catch (err) {
      if (last) throw err;
      await sleep(RETRY_DELAYS_MS[attempt]!);
      continue;
    }
    parsed = null;
    try {
      parsed = await resp.json();
    } catch {
      // handled below
    }
    const again = resp.status === 502 || resp.status === 503 || resp.status === 504 || (resp.status === 409 && apiErrorOf(parsed).code === "idempotency_in_progress");
    if (last || !again) break;
    await sleep(RETRY_DELAYS_MS[attempt]!);
  }
  if (!resp.ok) throw new Error(errorText(resp.status, parsed));
  if (parsed === null) throw new Error("aired: unexpected response format");
  return parsed as T;
}

/** One aired API GET: status and parsed JSON, never throwing on a non-2xx answer. */
async function apiGet(path: string): Promise<{ status: number; body: unknown }> {
  const resp = await fetch(`${apiBase()}${path}`, {
    headers: { "User-Agent": USER_AGENT, ...authHeaders() },
  });
  return { status: resp.status, body: await resp.json().catch(() => null) };
}

/** One aired API call: status and parsed JSON, never throwing on a non-2xx answer (data sources). */
async function apiCall(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  try {
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, ...authHeaders(), ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${apiBase()}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: resp.status, body: await resp.json().catch(() => null) };
  } catch (err) {
    return { status: 0, body: { error: { message: `Couldn't reach aired: ${err instanceof Error ? err.message : String(err)}` } } };
  }
}

/** Signed in here: the CLI's sign-in or an API key. */
function signedIn(): boolean {
  return readCliSession(apiBase()) !== null || apiKeyEnv() !== undefined;
}

async function publishHTML(
  content: { html?: string; markdown?: string; deck?: boolean; brand?: boolean | string },
  options: {
    title?: string;
    pin?: string;
    ttl?: number;
    permanent?: boolean;
    project?: string;
    update_token?: string;
    id?: string;
    message?: string;
    workspace?: string;
  } = {},
): Promise<PublishResult> {
  const body: Record<string, unknown> = { ...content };

  if (options.title !== undefined) body["title"] = options.title;
  if (options.pin !== undefined) body["pin"] = options.pin;
  if (options.ttl !== undefined) body["ttl"] = options.ttl;
  if (options.permanent === true) body["permanent"] = true;
  if (options.project !== undefined) body["project"] = options.project;
  if (options.update_token !== undefined) body["update_token"] = options.update_token;
  if (options.id !== undefined) body["id"] = options.id;
  if (options.message !== undefined) body["message"] = options.message;

  // A new key per publish, kept across its retries.
  return api<PublishResult>("POST", "/api/publish", body, { "Idempotency-Key": randomUUID(), ...workspaceHeaders(options.workspace) }, true);
}

/**
 * A logo for set_brand_kit: a data: URI or base64 passes through; anything
 * else is a local file path, read here. Only a file inside the server's
 * working folder (the project) is read, and only an image file is ever sent:
 * the extension must be .png, .jpg, .jpeg, .webp or .svg, it must be at
 * most 100 KB, and its first bytes must be that kind of image (the API
 * checks them again), so a path to any other file (a key, a config) is
 * refused before a byte of it leaves this machine.
 */
/**
 * The folder local files may come from: AIRED_MCP_ROOT if set, else the
 * folder this server runs in. Not the whole disk or the home folder (an app
 * that starts MCP servers there would otherwise let a prompt read ~/.ssh or
 * ~/Documents): then files are refused until AIRED_MCP_ROOT names a folder.
 */
function fileRoot(): string {
  const set = process.env.AIRED_MCP_ROOT?.trim();
  if (set) return realpathSync(set);
  const root = realpathSync(process.cwd());
  let home = "";
  try { home = realpathSync(homedir()); } catch { home = homedir(); }
  if (root === "/" || root === home || /^[A-Za-z]:\\?$/.test(root)) {
    throw new Error(`The aired MCP server is running in ${root}, so it won't read local files there. Start it in your project folder, set AIRED_MCP_ROOT to one, or pass the file as base64.`);
  }
  return root;
}

/**
 * publish_document's file_path: a .pdf inside fileRoot()
 * (after following links, so a prompt can't point it at ~/Desktop or ~/.ssh),
 * at most 15 MB (what the API takes as base64), starting like a PDF.
 */
async function readPdfArg(path: string): Promise<{ base64: string; name: string }> {
  const v = path.trim();
  let real: string;
  try {
    real = realpathSync(v);
    if (!statSync(real).isFile()) throw new Error("not a file");
  } catch {
    throw new Error(`Couldn't read ${JSON.stringify(v.slice(0, 120))}: pass the path of a .pdf file.`);
  }
  const root = fileRoot();
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`The PDF must be inside ${root} (the folder the aired MCP server runs in). Copy it there, or pass it as pdf_base64.`);
  }
  if (!/\.pdf$/i.test(real)) throw new Error("The file must be a .pdf. Export slides or documents as PDF first.");
  const size = statSync(real).size;
  if (size > 15 * 1024 * 1024) throw new Error(`The PDF is ${Math.ceil(size / 1024 / 1024)} MB; through the MCP the limit is 15 MB. Use \`aired publish file.pdf\` for bigger ones (up to 50 MB on Pro).`);
  const bytes = await readFile(real);
  if (!bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) throw new Error("That file isn't a PDF, so it wasn't sent.");
  return { base64: bytes.toString("base64"), name: real.split(/[\\/]/).pop() ?? "document.pdf" };
}

/**
 * upload_design_system_file's file_path: a file inside fileRoot() (after
 * following links, so a prompt can't point it at ~/Desktop or ~/.ssh), at
 * most 15 MB. The server reads its type from the bytes.
 */
async function readDsFileArg(path: string): Promise<{ base64: string; name: string }> {
  const v = path.trim();
  let real: string;
  try {
    real = realpathSync(v);
    if (!statSync(real).isFile()) throw new Error("not a file");
  } catch {
    throw new Error(`Couldn't read ${JSON.stringify(v.slice(0, 120))}: pass the path of a file.`);
  }
  const root = fileRoot();
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`The file must be inside ${root} (the folder the aired MCP server runs in). Copy it there, or pass it as content_base64.`);
  }
  const size = statSync(real).size;
  if (size > 15 * 1024 * 1024) throw new Error(`The file is ${Math.ceil(size / 1024 / 1024)} MB; a design system file can be at most 15 MB.`);
  const bytes = await readFile(real);
  return { base64: bytes.toString("base64"), name: real.split(/[\\/]/).pop() ?? "file" };
}

/**
 * A design system component file for set_design_system_components: when the
 * value is the path of a file inside the folder this server runs in, with
 * one of the expected extensions, its text; otherwise the value itself (the
 * file's text, sent inline). Links are followed before the folder check.
 */
async function readTextArg(value: string, exts: readonly string[]): Promise<string> {
  const v = value.trim();
  if (v.length > 1024 || v.includes("\n") || !exts.some((e) => v.toLowerCase().endsWith(e))) return value;
  let size: number | null = null;
  try {
    const st = statSync(v);
    if (st.isFile()) size = st.size;
  } catch {
    size = null;
  }
  if (size === null) return value;
  const root = fileRoot();
  const real = realpathSync(v);
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${v} must be inside ${root} (the folder the aired MCP server runs in). Copy it there, or send its text.`);
  }
  if (size > 6 * 1024 * 1024) throw new Error(`${v} is ${Math.ceil(size / 1024 / 1024)} MB; a bundle can be at most 6 MB.`);
  return readFile(real, "utf8");
}

async function readLogoArg(value: string): Promise<string> {
  const v = value.trim();
  if (v.startsWith("data:")) return v;
  let size: number | null = null;
  try {
    const st = statSync(v);
    if (st.isFile()) size = st.size;
  } catch {
    size = null;
  }
  if (size === null) {
    if (/^[A-Za-z0-9+/\s]+={0,2}$/.test(v) && v.length >= 16) return v;
    throw new Error(`Couldn't read the logo ${JSON.stringify(v.slice(0, 120))}: pass an image file path, base64 or a data: URI.`);
  }
  // Only files inside the folder this server runs in (the project), after
  // following links: a prompt can't point it at ~/Desktop or ~/.ssh.
  const root = fileRoot();
  const real = realpathSync(v);
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`The logo file must be inside ${root} (the folder the aired MCP server runs in). Copy it there, or pass it as base64 or a data: URI.`);
  }
  if (!/\.(png|jpe?g|webp|svg)$/i.test(v)) throw new Error("The logo file must be a .png, .jpg, .webp or .svg image.");
  if (size > 100 * 1024) throw new Error(`The logo file is ${Math.ceil(size / 1024)} KB; the limit is 100 KB.`);
  const bytes = await readFile(v);
  if (!looksLikeImage(bytes)) throw new Error("That file isn't a PNG, JPEG, WebP or SVG image, so it wasn't sent.");
  return bytes.toString("base64");
}

/** Whether text opens with <svg> after any BOM, whitespace, XML declaration, comments and DOCTYPE (a plain scan, no backtracking regex). */
function opensAsSvg(text: string): boolean {
  const s = text.replace(/^\uFEFF/, "");
  let i = 0;
  for (let n = 0; n < 100; n++) {
    while (i < s.length && " \n\r\t".includes(s[i]!)) i++;
    let end = -1;
    if (s.startsWith("<!--", i)) end = s.indexOf("-->", i + 4) + 3;
    else if (s.startsWith("<?", i)) end = s.indexOf("?>", i + 2) + 2;
    else if (s.slice(i, i + 9).toLowerCase() === "<!doctype") end = s.indexOf(">", i) + 1;
    else return s.slice(i, i + 4).toLowerCase() === "<svg" && " \n\r\t>/".includes(s[i + 4] ?? "x");
    if (end <= 0) return false;
    i = end;
  }
  return false;
}

/** The first bytes of a PNG, JPEG, WebP or SVG (the API sniffs them again, lib/brand-kit.ts sniffLogo). */
function looksLikeImage(b: Buffer): boolean {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return true;
  return opensAsSvg(b.toString("utf8", 0, 4096));
}

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const server = new McpServer({
  name: "aired",
  // Set at build time by apps/cli/build.mjs (the npm package version).
  version: typeof __AIRED_VERSION__ === "string" ? __AIRED_VERSION__ : "0.0.0-dev",
});

server.registerTool(
  "publish_html",
  {
    title: "Publish HTML",
    description:
      "Publish HTML or Markdown (a string or a file) to a shareable URL. Returns a live URL that renders it in a browser. Markdown (or a .md file) becomes a clean, readable doc; with deck: true it becomes slides split on --- lines, and HTML with <section> slides works too. get_template has ready-made starters. Pass update_token from a previous publish to update the same URL; the content it replaces is kept as a version (list_versions, restore_version). Change the PIN, expiry, view limit or title later with set_options.",
    inputSchema: {
      html: z.string().optional().describe("HTML content to publish"),
      ...CONTENT_INPUT,
      ...BRAND_INPUT,
      file_path: z.string().optional().describe("Path to an HTML or Markdown (.md) file, or a folder with index.html (alternative to html)"),
      title: z.string().optional().describe("Page title"),
      pin: z.string().optional().describe("PIN to protect access. Needs an account (aired login or AIRED_API_KEY)"),
      ttl_seconds: z.number().optional().describe("Time to live in seconds (default: 604800 = 7 days; without an account 30 days, and at most 30 days)"),
      permanent: z.boolean().optional().describe("If true, page never expires. Needs an account: without one a page lasts 30 days at most"),
      project: z.string().optional().describe("Group this page under a project on your dashboard (e.g. the repo or app name). Not auto-detected over MCP — pass it explicitly to organize related pages together."),
      update_token: z.string().optional().describe("Pass a previously returned token to update the same URL instead of creating a new one"),
      id: z.string().optional().describe("Page ID — required when update_token is provided to update the same URL"),
      ...MESSAGE_INPUT,
      ...WORKSPACE_INPUT,
    },
    outputSchema: outputShapes.publish_html,
    annotations: { title: "Publish HTML", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: cardToolMeta("publish_html"),
  },
  async ({ html, markdown, deck, brand, file_path, title, pin, ttl_seconds, permanent, project, update_token, id, message, workspace }) => {
    // Resolve the content: HTML, or Markdown (a .md file counts as Markdown)
    let content: string;
    let isMarkdown = false;

    if (markdown !== undefined) {
      content = markdown;
      isMarkdown = true;
    } else if (html !== undefined) {
      content = html;
    } else if (file_path !== undefined) {
      try {
        const s = statSync(file_path);
        if (s.isDirectory()) {
          // Bundle directory into single HTML
          const indexPath = join(file_path, "index.html");
          try {
            accessSync(indexPath, constants.R_OK);
          } catch {
            return {
              content: [{ type: "text", text: `No index.html found in directory: ${file_path}` }],
              isError: true,
            };
          }
          // Loaded with require so tsc does not typecheck the package's raw
          // .ts sources (its "types" field points at them); same as apps/cli.
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { default: packToString } = require("@joplin/htmlpack/packToString") as {
            default: PackToString;
          };
          const baseDir = dirname(indexPath);
          const inputHtml = readFileSync(indexPath, "utf-8");
          content = await packToString(baseDir, inputHtml, {
            async exists(p: string) {
              try { await access(p, constants.R_OK); return true; } catch { return false; }
            },
            async readFileText(p: string) {
              return readFile(p, "utf-8");
            },
            async readFileDataUri(p: string) {
              const { default: Datauri } = await import("datauri/sync");
              // Empty string is how htmlpack already treats an unreadable file.
              return Datauri(p).content ?? "";
            },
          });
        } else {
          content = readFileSync(file_path, "utf-8");
          isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(file_path);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error reading file: ${message}` }],
          isError: true,
        };
      }
    } else {
      return {
        content: [{ type: "text", text: `${MISSING_CONTENT} Or pass file_path.` }],
        isError: true,
      };
    }

    // If update_token is provided but id is missing, we can't target the same page
    if (update_token !== undefined && id === undefined) {
      return {
        content: [
          {
            type: "text",
            text: "When providing update_token, you must also provide the page id (returned from the original publish call). Without id, a new page would be created instead of updating the existing one.",
          },
        ],
        isError: true,
      };
    }

    try {
      const sent = isMarkdown ? { markdown: content } : { html: content };
      const result = await publishHTML({ ...sent, ...(deck !== undefined ? { deck } : {}), ...(brand !== undefined ? { brand } : {}) }, {
        title,
        pin,
        ttl: ttl_seconds,
        permanent,
        project,
        update_token,
        id,
        message,
        workspace,
      });

      const lines: string[] = [];
      lines.push(`Published to ${result.url}`);
      lines.push(`Update token: ${result.update_token}`);

      if (result.expiresAt !== null) {
        const expiry = new Date(result.expiresAt);
        lines.push(`Expires: ${expiry.toISOString().split("T")[0]}`);
      } else {
        lines.push("Expires: never (permanent)");
      }

      lines.push("");
      lines.push("Pass update_token and id to update the same URL.");
      // Without an account a page lasts 30 days at most; a free sign-in keeps it.
      if (result.claim_url) lines.push(anonKeepLine(result.claim_url));
      const brandResult = brandOut(result);
      if (brandResult !== undefined) lines.push(brandResult.applied ? `Design system applied: ${JSON.stringify(brandResult.kit ?? "")}${brandResult.system !== undefined ? ` (${brandResult.system})` : ""}.` : (brandResult.message ?? "Published without the design system."));
      if (result.kind === "deck") {
        lines.push(`Slides: ${result.slides ?? 0}. Link to one with #/N, e.g. ${result.url}#/2`);
        if (result.presenter_url) lines.push(`Speaker view (notes, only for the signed-in owner): ${result.presenter_url}`);
      }

      // The page card (lib/mcp-card.ts): a signed-in publish without a token makes your own page.
      const answer = {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: publishOut(result, { updated: update_token !== undefined, owner: null }),
      };
      return withCard(
        answer,
        {
          action: update_token !== undefined ? "updated" : "published",
          title: cardTitle({ title, ...(isMarkdown ? { markdown: content } : { html: content }) }),
          mine: signedIn() && update_token === undefined,
          origin: apiBase(),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Error: ${message}` }],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "get_page",
  {
    title: "Get a page",
    description: GET_PAGE_DESCRIPTION,
    inputSchema: getPageInput,
    outputSchema: outputShapes.get_page,
    annotations: { title: "Get a page", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: cardToolMeta("get_page"),
  },
  carded(apiBase(), async ({ id, update_token, include_source }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const body = await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/details`, undefined, headers);
      const source = include_source === true ? await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/source`, undefined, headers) : undefined;
      const page = getPageOut(body, apiBase(), source);
      return { content: [{ type: "text" as const, text: getPageText(page) }], structuredContent: page };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  }, (args, out) => ({ action: "page", title: typeof out.title === "string" ? out.title : null, mine: signedIn() && args.update_token === undefined })),
);

server.registerTool(
  "set_options",
  {
    title: "Change page settings",
    description:
      "Change who can open a page (anyone, a PIN, or only named people who confirm their email with a code), its expiry (a TTL, or permanent), view limit, title, project, or whether viewers can comment after publishing, without sending its HTML again. Send only what should change. For pages your account owns, or any page whose update_token you pass; sharing with named people needs sign-in.",
    inputSchema: setOptionsInput,
    outputSchema: outputShapes.set_options,
    annotations: { title: "Change page settings", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async (args) => {
    if (!PAGE_ID.test(args.id)) return toolError("That isn't a page id.");
    try {
      const path = `/api/pages/${encodeURIComponent(args.id)}`;
      // The data-layer settings go to their own endpoint, signed in only.
      const collect = collectPatchBody(args);
      if (collect !== null) await api<unknown>("PATCH", `${path}/responses`, collect);
      const body =
        collect !== null && !changesPageSettings(args)
          ? {
              ...((await api<Record<string, unknown>>("GET", `${path}/details`))),
              changed: [...(args.public_results !== undefined ? ["public_results"] : []), ...(args.accept_responses !== undefined ? ["accept_responses"] : [])],
            }
          : await api<unknown>("PATCH", path, patchBody(args));
      const page = setOptionsOut(body, apiBase());
      const lead = page.changed.length > 0 ? `Changed ${page.changed.join(", ")} of` : "Settings of";
      return { content: [{ type: "text" as const, text: pageText(page, lead) }], structuredContent: page };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "list_versions",
  {
    title: "List a page's versions",
    description: LIST_VERSIONS_DESCRIPTION,
    inputSchema: listVersionsInput,
    outputSchema: outputShapes.list_versions,
    annotations: { title: "List a page's versions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, update_token }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const out = versionsOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/versions`, undefined, headers), apiBase());
      return { content: [{ type: "text" as const, text: versionsText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "diff_versions",
  {
    title: "See what changed between versions",
    description: DIFF_VERSIONS_DESCRIPTION,
    inputSchema: diffVersionsInput,
    outputSchema: outputShapes.diff_versions,
    annotations: { title: "See what changed between versions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, version, against, view, update_token }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const list = versionsOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/versions`, undefined, headers), apiBase());
      const pair = diffPair(list, version, against);
      if (typeof pair === "string") return toolError(pair);
      const shown = view ?? "text";
      const out = diffOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/versions/${pair.from}/diff/${pair.to}?view=${shown}`, undefined, headers), apiBase(), shown);
      return { content: [{ type: "text" as const, text: diffText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "restore_version",
  {
    title: "Restore a page version",
    description: RESTORE_VERSION_DESCRIPTION,
    inputSchema: restoreVersionInput,
    outputSchema: outputShapes.restore_version,
    annotations: { title: "Restore a page version", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: cardToolMeta("restore_version"),
  },
  carded(apiBase(), async ({ id, version, update_token, message }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const out = restoreOut(
        await api<unknown>("POST", `/api/pages/${encodeURIComponent(id)}/versions/${version}/restore`, {
          ...(update_token !== undefined ? { update_token } : {}),
          ...(message !== undefined ? { message } : {}),
        }),
      );
      return { content: [{ type: "text" as const, text: restoreText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  }, (args) => ({ action: "restored", title: null, mine: signedIn() && args.update_token === undefined })),
);

server.registerTool(
  "check_page",
  {
    title: "Check a page in a browser",
    description: CHECK_DESCRIPTION,
    inputSchema: checkInput,
    outputSchema: outputShapes.check_page,
    annotations: { title: "Check a page in a browser", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ id, update_token, viewport, include_screenshot }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    const withImage = include_screenshot !== false;
    try {
      const body = await api<unknown>("POST", `/api/pages/${encodeURIComponent(id)}/check`, {
        ...(update_token !== undefined ? { update_token } : {}),
        ...(viewport !== undefined ? { viewport } : {}),
        inline_screenshot: withImage,
      });
      return { content: checkContent(body, withImage), structuredContent: checkOut(body) };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "export_pdf",
  {
    title: "Export a page as a PDF",
    description: EXPORT_PDF_DESCRIPTION,
    inputSchema: exportPdfInput,
    outputSchema: outputShapes.export_pdf,
    annotations: { title: "Export a page as a PDF", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ id, update_token, notes, paper }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const out = exportPdfOut(
        await api<unknown>("POST", `/api/pages/${encodeURIComponent(id)}/pdf`, {
          ...(update_token !== undefined ? { update_token } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(paper !== undefined ? { paper } : {}),
        }),
      );
      return { content: [{ type: "text" as const, text: exportPdfText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "export_page",
  {
    title: "Export a page as PNG, PowerPoint, Markdown or HTML",
    description: EXPORT_PAGE_DESCRIPTION,
    inputSchema: exportPageInput,
    outputSchema: outputShapes.export_page,
    annotations: { title: "Export a page as PNG, PowerPoint, Markdown or HTML", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ id, update_token, ...options }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    try {
      const out = exportPageOut(
        await api<unknown>("POST", `/api/pages/${encodeURIComponent(id)}/export`, {
          ...options,
          ...(update_token !== undefined ? { update_token } : {}),
        }),
      );
      return { content: [{ type: "text" as const, text: exportPageText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "send_feedback",
  {
    title: "Send feedback to aired",
    description: FEEDBACK_DESCRIPTION,
    inputSchema: feedbackInput,
    outputSchema: outputShapes.send_feedback,
    annotations: { title: "Send feedback to aired", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      const out = feedbackOut(await api<unknown>("POST", "/api/feedback", { ...args, source: "mcp", actor: "agent" }));
      return { content: [{ type: "text" as const, text: `Feedback sent: ${out.id}\n${out.message}` }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

registerTemplateTool(server);
server.registerTool(
  "get_responses",
  {
    title: "Read a page's responses",
    description: RESPONSES_DESCRIPTION,
    inputSchema: responsesInput,
    outputSchema: outputShapes.get_responses,
    annotations: { title: "Read a page's responses", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, limit, cursor, format }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    const q = new URLSearchParams();
    if (limit !== undefined) q.set("limit", String(limit));
    if (cursor) q.set("cursor", cursor);
    try {
      const out = responsesOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/responses${q.size ? `?${q}` : ""}`), { csv: format === "csv" });
      return { content: [{ type: "text" as const, text: responsesText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "duplicate_page",
  {
    title: "Duplicate a page",
    description: DUPLICATE_DESCRIPTION,
    inputSchema: duplicateInput,
    outputSchema: outputShapes.duplicate_page,
    annotations: { title: "Duplicate a page", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ id }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      const out = duplicateOut(await api<unknown>("POST", `/api/pages/${encodeURIComponent(id)}/duplicate`, {}));
      return { content: [{ type: "text" as const, text: duplicateText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "list_comments",
  {
    title: "Read a page's comments",
    description: LIST_COMMENTS_DESCRIPTION,
    inputSchema: listCommentsInput,
    outputSchema: outputShapes.list_comments,
    annotations: { title: "Read a page's comments", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, status }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      const out = listCommentsOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/comments?status=${status ?? "open"}`), apiBase());
      return { content: [{ type: "text" as const, text: listCommentsText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "reply_comment",
  {
    title: "Reply to a comment",
    description: REPLY_COMMENT_DESCRIPTION,
    inputSchema: replyCommentInput,
    outputSchema: outputShapes.reply_comment,
    annotations: { title: "Reply to a comment", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ thread, body }) => {
    if (!COMMENT_THREAD_ID.test(thread)) return toolError("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      const out = { thread: commentThreadOut(await api<unknown>("POST", `/api/comments/${thread}/replies`, { body })) };
      return { content: [{ type: "text" as const, text: commentThreadText(out.thread, "Replied.") }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "resolve_comment",
  {
    title: "Resolve a comment",
    description: RESOLVE_COMMENT_DESCRIPTION,
    inputSchema: resolveCommentInput,
    outputSchema: outputShapes.resolve_comment,
    annotations: { title: "Resolve a comment", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ thread, resolved }) => {
    if (!COMMENT_THREAD_ID.test(thread)) return toolError("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      const out = { thread: commentThreadOut(await api<unknown>("POST", `/api/comments/${thread}/${resolved === false ? "reopen" : "resolve"}`, {})) };
      return { content: [{ type: "text" as const, text: commentThreadText(out.thread, out.thread.status === "resolved" ? "Resolved." : "Reopened.") }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "delete_comment",
  {
    title: "Delete a comment",
    description: DELETE_COMMENT_DESCRIPTION,
    inputSchema: deleteCommentInput,
    outputSchema: outputShapes.delete_comment,
    annotations: { title: "Delete a comment", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ thread }) => {
    if (!COMMENT_THREAD_ID.test(thread)) return toolError("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      await api<unknown>("DELETE", `/api/comments/${thread}`);
      const out = { id: thread, deleted: true };
      return { content: [{ type: "text" as const, text: `Deleted comment ${thread} and its replies.` }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "update_data",
  {
    title: "Push live data to a page",
    description: UPDATE_DATA_DESCRIPTION,
    inputSchema: updateDataInput,
    outputSchema: outputShapes.update_data,
    annotations: { title: "Push live data to a page", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  async ({ id, data }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError("Sign in first: run `aired login`, or set AIRED_API_KEY.");
    try {
      const out = updateDataOut(await api<unknown>("PUT", `/api/pages/${encodeURIComponent(id)}/data`, { data }));
      return { content: [{ type: "text" as const, text: updateDataText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

const SIGN_IN_FIRST = "Sign in first: run `aired login`, or set AIRED_API_KEY.";
// Multi-file sites: publish_site, a files map as one link (lib/mcp-site.ts).
registerSiteTool(server, { call: apiCall, login: () => (signedIn() ? "" : null) });
registerSourceTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });
// "See who opened it": recipient links and who opened a page.
registerOpensTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });
// PDF documents and data rooms; a PDF can be a local file here.
registerRoomTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST, readPdf: readPdfArg });
// Custom domains: add, list, status, map a page, remove.
registerDomainTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });
registerClosingTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });
registerAlertsTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });
// Brand kits: get_brand_kit and set_brand_kit; a logo can be a local file here.
registerBrandTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST, readLogo: readLogoArg, readFile: readDsFileArg, readText: readTextArg });
registerDesignVersionTools(server, { call: apiCall, signedIn, signInText: SIGN_IN_FIRST });

server.registerTool(
  "set_db_rules",
  {
    title: "Set a page's database rules",
    description: SET_DB_RULES_DESCRIPTION,
    inputSchema: setDbRulesInput,
    outputSchema: dbOutputShapes.set_db_rules,
    annotations: { title: "Set a page's database rules", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  async ({ id, rules }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError(SIGN_IN_FIRST);
    try {
      const out = setDbRulesOut(await api<unknown>("PUT", `/api/pages/${encodeURIComponent(id)}/db/rules`, { rules }));
      return { content: [{ type: "text" as const, text: setDbRulesText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "query_page_data",
  {
    title: "Read a page's database",
    description: QUERY_PAGE_DATA_DESCRIPTION,
    inputSchema: queryPageDataInput,
    outputSchema: dbOutputShapes.query_page_data,
    annotations: { title: "Read a page's database", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, collection, limit, cursor }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError(SIGN_IN_FIRST);
    try {
      const overview = await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/db`);
      let rows: unknown = null;
      if (collection !== undefined) {
        const q = new URLSearchParams({ collection });
        if (limit !== undefined) q.set("limit", String(limit));
        if (cursor) q.set("cursor", cursor);
        rows = await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/db/rows?${q}`);
      }
      const out = queryPageDataOut(overview, rows);
      return { content: [{ type: "text" as const, text: queryPageDataText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "write_page_data",
  {
    title: "Write a row to a page's database",
    description: WRITE_PAGE_DATA_DESCRIPTION,
    inputSchema: writePageDataInput,
    outputSchema: dbOutputShapes.write_page_data,
    annotations: { title: "Write a row to a page's database", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (args) => {
    if (!PAGE_ID.test(args.id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError(SIGN_IN_FIRST);
    const call = writePageDataCall(args);
    if (!call.ok) return toolError(call.error);
    try {
      const out = writePageDataOut(await api<unknown>(call.method, call.path, call.body), call.method === "DELETE");
      return { content: [{ type: "text" as const, text: writePageDataText(out, call.method === "DELETE") }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "export_page_data",
  {
    title: "Export a page's database",
    description: EXPORT_PAGE_DATA_DESCRIPTION,
    inputSchema: exportPageDataInput,
    outputSchema: dbOutputShapes.export_page_data,
    annotations: { title: "Export a page's database", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ id, collection, format }) => {
    if (!PAGE_ID.test(id)) return toolError("That isn't a page id.");
    if (!signedIn()) return toolError(SIGN_IN_FIRST);
    if (format === "csv" && collection === undefined) return toolError("CSV is one collection at a time: add collection.");
    const q = new URLSearchParams({ format: "json" });
    if (collection !== undefined) q.set("collection", collection);
    try {
      const out = exportPageDataOut(await api<unknown>("GET", `/api/pages/${encodeURIComponent(id)}/db/export?${q}`), { collection: collection ?? null, csv: format === "csv" });
      return { content: [{ type: "text" as const, text: exportPageDataText(out) }], structuredContent: out };
    } catch (err) {
      return toolError(`Error: ${errorMessage(err)}`);
    }
  },
);

// Team workspaces: list_workspaces and share_page (the worker's lib/mcp-workspaces.ts).
registerWorkspaceTools(server, { call: (method, path, body) => apiCall(method, path, body), signedIn, signInText: "Sign in first: run `aired login` (or set AIRED_API_KEY)." });

registerPrompts(server);
registerCard(server, apiBase());
// Signed in or not is read on each call, so `aired login` mid-session counts.
registerResources(server, {
  origin: apiBase(),
  get signedIn() {
    return signedIn();
  },
  get: apiGet,
  skills: SKILL_FILES,
  ResourceTemplate,
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

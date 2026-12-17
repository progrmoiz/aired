import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { PAGE_INPUT_LIMITS } from "@aired/core";
import { billingEnabled, upgradeUrl } from "../lib/entitlements.js";
import { agentName } from "../lib/agent-name.ts";
import { siteOrigin } from "../lib/origin.ts";
import { TIERS } from "../lib/rate-limit-tiers.js";
import {
  signInRequiredText,
  accountResult,
  anonymousPublishResult,
  anonymousUpdateResult,
  apiErrorMessage,
  apiErrorResult,
  deleteResult,
  feedbackResult,
  listResult,
  pageResult,
  projectsResult,
  publishResult,
  publishUpdateResult,
  setOptionsResult,
  updateResult,
  type ToolResult,
} from "../lib/mcp-account.js";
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
  FEEDBACK_DESCRIPTION,
  contentOut,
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
  checkContent,
  checkInput,
  checkOut,
  feedbackInput,
  outputShapes,
  patchBody,
  setOptionsInput,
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
  type SlideStatsInput,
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
} from "../lib/mcp-shapes.ts";
import { registerPrompts, registerResources } from "../lib/mcp-extras.ts";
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
} from "../lib/mcp-db-shapes.ts";
import { carded, cardTitle, cardToolMeta, registerCard } from "../lib/mcp-card.ts";
import { BRAND_INPUT, CONTENT_INPUT, GET_PAGE_DESCRIPTION, getPageInput, MISSING_CONTENT, registerTemplateTool } from "../lib/mcp-templates.ts";
import { registerBrandTools } from "../lib/mcp-brand.ts";
import { registerDesignVersionTools } from "../lib/mcp-ds-versions.ts";
import { registerSourceTools } from "../lib/mcp-sources.ts";
import { registerOpensTools } from "../lib/mcp-opens.ts";
import { registerSiteTool } from "../lib/mcp-site.ts";
import { registerRoomTools } from "../lib/mcp-rooms.ts";
import { registerAlertsTools } from "../lib/mcp-alerts.ts";
import { registerTransferTools } from "../lib/mcp-transfer.ts";
import { registerDomainTools } from "../lib/mcp-domains.ts";
import { registerWorkspaceTools, WORKSPACE_INPUT, workspaceHeaders } from "../lib/mcp-workspaces.ts";
import { registerClosingTools } from "../lib/mcp-closing.ts";
// The aired skills, bundled as text (wrangler.toml [[rules]]), served as resources.
import { SKILL_FILES } from "../lib/skill-files.ts";

/**
 * A tool call passed to the HTTP API in-process. A signed-in caller's (API
 * key or OAuth) carries their credentials, so the API's ownership, plan
 * limits, rate limits and claim rules apply exactly as for any other
 * request; an anonymous caller's carries none, only the IP. `headers` adds
 * request headers (X-Update-Token).
 */
type CallApi = (
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; body: unknown }>;

/** A caller signed in with an API key or OAuth. */
type SignedIn = {
  login: string;
  origin: string;
};

const signInRequired = (origin: string): ToolResult => ({ content: [{ type: "text", text: signInRequiredText(origin) }], isError: true });

/** Page ids as generateId makes them; anything else never reaches the API path. */
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const badId = (): ToolResult => ({ content: [{ type: "text", text: "That isn't a page id." }], isError: true });
const errorText = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/**
 * The hosted MCP server. It reads and writes nothing itself: every tool
 * calls the HTTP API in-process (callApi), so the API's rules apply to MCP
 * callers exactly as to anyone else (lib/pages-service.ts). `env` gives only
 * the site origin and whether billing is on, for the answers' wording.
 */
export function createAiredMcpServer(
  env: { SITE_ORIGIN?: string; BILLING_ENABLED?: string },
  signedIn: SignedIn | null,
  callApi: CallApi,
) {
  const server = new McpServer({
    name: "aired",
    version: "1.20.0",
  });
  const origin = siteOrigin(env);

  server.registerTool(
    "publish_html",
    {
      title: "Publish HTML",
      description:
        "Publish HTML or Markdown to a shareable URL. Returns a live URL that renders it in a browser. Send markdown instead of html for a clean, readable doc; for slides, send Markdown split on --- lines (or HTML with <section> slides) with deck: true, and get_template has ready-made starters. Pass update_token from a previous publish to update the same URL; the content it replaces is kept as a version (list_versions, restore_version). With an aired API key, pages belong to your account (permanent by default) and you can update your own pages by id without a token. Change the PIN, expiry, view limit, title or project later with set_options. Signed in, pass project to file it on the dashboard (list_projects names the ones that exist).",
      inputSchema: {
      html: z.string().optional().describe("HTML content to publish (or send markdown instead)"),
      ...CONTENT_INPUT,
      ...BRAND_INPUT,
      title: z.string().optional().describe("Page title"),
      pin: z.string().max(PAGE_INPUT_LIMITS.pinMax).optional().describe("PIN to protect access"),
      ttl_seconds: z
        .number()
        .max(PAGE_INPUT_LIMITS.ttlMaxSeconds)
        .optional()
        .describe("Time to live in seconds (default: 604800 = 7 days; at most a year, use permanent for longer)"),
      permanent: z
        .boolean()
        .optional()
        .describe("If true, page never expires"),
      update_token: z
        .string()
        .optional()
        .describe("Token from a previous publish to update the same URL"),
      id: z
        .string()
        .optional()
        .describe("Page ID — required when update_token is provided"),
      project: z
        .string()
        .max(64)
        .optional()
        .describe("File the page in this project on the person's dashboard (signed in). Pass it when the person names a project, client or topic, or the page clearly belongs with pages already in one (list_projects gives the names; any case matches). A new name makes a new project. Leave it out otherwise, and the page goes under Not in a project. When updating a page (by id, or with its update_token), passing it moves the page; leaving it out keeps the page where it is"),
      ...MESSAGE_INPUT,
      ...WORKSPACE_INPUT,
      },
      outputSchema: outputShapes.publish_html,
      annotations: { title: "Publish HTML", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: cardToolMeta("publish_html"),
    },
    carded(origin, async ({ html, markdown, deck, brand, title, pin, ttl_seconds, permanent, update_token, id: existingId, project, message, workspace }) => {
      if (html === undefined && markdown === undefined) return errorText(MISSING_CONTENT);
      if (typeof update_token === "string" && typeof existingId !== "string") {
        return errorText("When providing update_token, you must also provide the page id.");
      }
      if (typeof existingId === "string" && !PAGE_ID.test(existingId)) return badId();
      // Sent on to the API as given: it renders Markdown and decks, checks
      // sizes, spam, tokens and limits the same way for every caller
      // (lib/pages-service.ts), signed in or anonymous.
      const body = {
        ...(html !== undefined ? { html } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        ...(deck !== undefined ? { deck } : {}),
        ...(brand !== undefined ? { brand } : {}),
        ...(message !== undefined ? { message } : {}),
      };
      // Your own page by id: no token needed. Anonymous callers need its token.
      if (typeof existingId === "string" && typeof update_token !== "string") {
        if (signedIn === null) return errorText(`Pass the page's update_token with its id, or sign in. ${signInRequiredText(origin)}`);
        const res = await callApi("PUT", `/api/pages/${encodeURIComponent(existingId)}`, { ...body, title });
        if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
        // An update keeps the page's project; passing one moves it there.
        if (typeof project === "string") {
          const moved = await callApi("PATCH", `/api/pages/${encodeURIComponent(existingId)}`, { project });
          if (moved.status !== 200) return apiErrorResult(moved.status, moved.body, origin);
        }
        return publishUpdateResult(res.body, signedIn.login);
      }
      const isTokenUpdate = typeof update_token === "string";
      const res = await callApi("POST", "/api/publish", {
        ...body,
        title,
        pin,
        ...(typeof ttl_seconds === "number" ? { ttl: ttl_seconds } : {}),
        ...(typeof permanent === "boolean" ? { permanent } : {}),
        ...(isTokenUpdate ? { update_token, id: existingId } : {}),
        ...(typeof project === "string" && !isTokenUpdate ? { project } : {}),
      }, workspaceHeaders(workspace));
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      // A token update keeps the page's project; passing one moves it, with the same token.
      if (isTokenUpdate && typeof project === "string") {
        const moved = await callApi("PATCH", `/api/pages/${encodeURIComponent(String(existingId))}`, { project, update_token });
        if (moved.status !== 200) return apiErrorResult(moved.status, moved.body, origin);
      }
      // A token update may be of a page the caller doesn't own: don't claim it's theirs.
      if (isTokenUpdate) return signedIn !== null ? publishUpdateResult(res.body, null) : anonymousUpdateResult(res.body);
      return signedIn !== null ? publishResult(res.body, signedIn.login) : anonymousPublishResult(res.body, origin);
    }, (args, out) => ({
      action: out.updated === true ? "updated" : "published",
      title: cardTitle(args),
      // Signed-in publishes of your own page name you as its owner; token updates and anonymous pages don't.
      mine: signedIn !== null && typeof out.owner === "string",
    })),
  );

  // --- Page settings and feedback (signed in, or with the page's token) -----

  server.registerTool(
    "get_page",
    {
      title: "Get a page",
      description:
        GET_PAGE_DESCRIPTION,
      inputSchema: getPageInput,
      outputSchema: outputShapes.get_page,
      annotations: { title: "Get a page", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: cardToolMeta("get_page"),
    },
    carded(origin, async ({ id, update_token, include_source }) => {
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/details`, undefined, headers);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      // A deck, for its signed-in owner: its per-slide numbers (Pro), or the upgrade link.
      let slideStats: SlideStatsInput | undefined;
      if (signedIn !== null && update_token === undefined && (res.body as { kind?: unknown } | null)?.kind === "deck") {
        const st = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/slides?days=30`);
        if (st.status === 200) slideStats = { stats: st.body };
        else if (st.status === 402) slideStats = { upgradeUrl: upgradeUrl(origin, "slides") };
      }
      if (include_source !== true) return pageResult(res.body, origin, undefined, slideStats);
      const src = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/source`, undefined, headers);
      return src.status === 200 ? pageResult(res.body, origin, src.body, slideStats) : apiErrorResult(src.status, src.body, origin);
    }, (args, out) => ({
      action: "page",
      title: typeof out.title === "string" ? out.title : null,
      // Details without a token: the API let the signed-in caller in as the owner.
      mine: signedIn !== null && args.update_token === undefined,
    })),
  );

  server.registerTool(
    "set_options",
    {
      title: "Change page settings",
      description:
        "Change who can open a page (anyone, a PIN, or only named people who confirm their email with a code), its expiry (a TTL, or permanent), view limit, title, project, or whether viewers can comment after publishing, without sending its HTML again. Send only what should change. For your own pages, or any page whose update_token you pass; sharing with named people needs sign-in.",
      inputSchema: setOptionsInput,
      outputSchema: outputShapes.set_options,
      annotations: { title: "Change page settings", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!PAGE_ID.test(args.id)) return badId();
      if (signedIn === null && args.update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const page = `/api/pages/${encodeURIComponent(args.id)}`;
      // The data-layer settings (public_results, accept_responses) go to their own endpoint, signed in only.
      const collect = collectPatchBody(args);
      if (collect !== null) {
        if (signedIn === null) return signInRequired(origin);
        const res = await callApi("PATCH", `${page}/responses`, collect);
        if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
        if (!changesPageSettings(args)) {
          const details = await callApi("GET", `${page}/details`);
          if (details.status !== 200) return apiErrorResult(details.status, details.body, origin);
          const changed = [...(args.public_results !== undefined ? ["public_results"] : []), ...(args.accept_responses !== undefined ? ["accept_responses"] : [])];
          return setOptionsResult({ ...(details.body as object), changed }, origin);
        }
      }
      const res = await callApi("PATCH", page, patchBody(args));
      return res.status === 200 ? setOptionsResult(res.body, origin) : apiErrorResult(res.status, res.body, origin);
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
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/versions`, undefined, headers);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = versionsOut(res.body, origin);
      return { content: [{ type: "text" as const, text: versionsText(out) }], structuredContent: out };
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
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const headers: Record<string, string> = update_token ? { "X-Update-Token": update_token } : {};
      const listed = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/versions`, undefined, headers);
      if (listed.status !== 200) return apiErrorResult(listed.status, listed.body, origin);
      const pair = diffPair(versionsOut(listed.body, origin), version, against);
      if (typeof pair === "string") return errorText(pair);
      const shown = view ?? "text";
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/versions/${pair.from}/diff/${pair.to}?view=${shown}`, undefined, headers);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = diffOut(res.body, origin, shown);
      return { content: [{ type: "text" as const, text: diffText(out) }], structuredContent: out };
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
    carded(origin, async ({ id, version, update_token, message }) => {
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const res = await callApi("POST", `/api/pages/${encodeURIComponent(id)}/versions/${version}/restore`, {
        ...(update_token !== undefined ? { update_token } : {}),
        ...(message !== undefined ? { message } : {}),
      });
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = restoreOut(res.body);
      return { content: [{ type: "text" as const, text: restoreText(out) }], structuredContent: out };
    }, (args) => ({ action: "restored", title: null, mine: signedIn !== null && args.update_token === undefined })),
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
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const withImage = include_screenshot !== false;
      const res = await callApi("POST", `/api/pages/${encodeURIComponent(id)}/check`, {
        ...(update_token !== undefined ? { update_token } : {}),
        ...(viewport !== undefined ? { viewport } : {}),
        inline_screenshot: withImage,
      });
      if (res.status === 200) return { content: checkContent(res.body, withImage), structuredContent: checkOut(res.body) };
      // Not "wait before publishing again": a busy browser or a spent budget isn't about publishing.
      if (res.status === 429 || res.status === 503) return errorText(apiErrorMessage(res.status, res.body));
      return apiErrorResult(res.status, res.body, origin);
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
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const res = await callApi("POST", `/api/pages/${encodeURIComponent(id)}/pdf`, {
        ...(update_token !== undefined ? { update_token } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(paper !== undefined ? { paper } : {}),
      });
      if (res.status === 200) {
        const out = exportPdfOut(res.body);
        return { content: [{ type: "text" as const, text: exportPdfText(out) }], structuredContent: out };
      }
      // A busy browser or a spent budget isn't about publishing.
      if (res.status === 429 || res.status === 503) return errorText(apiErrorMessage(res.status, res.body));
      return apiErrorResult(res.status, res.body, origin);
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
      if (!PAGE_ID.test(id)) return badId();
      if (signedIn === null && update_token === undefined) {
        return errorText(`Pass the page's update_token, or sign in. ${signInRequiredText(origin)}`);
      }
      const res = await callApi("POST", `/api/pages/${encodeURIComponent(id)}/export`, {
        ...options,
        ...(update_token !== undefined ? { update_token } : {}),
      });
      if (res.status === 200) {
        const out = exportPageOut(res.body);
        return { content: [{ type: "text" as const, text: exportPageText(out) }], structuredContent: out };
      }
      // A busy browser or a spent budget isn't about publishing.
      if (res.status === 429 || res.status === 503) return errorText(apiErrorMessage(res.status, res.body));
      return apiErrorResult(res.status, res.body, origin);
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
      const res = await callApi("POST", "/api/feedback", { ...args, source: "mcp", actor: "agent" });
      return res.status === 200 ? feedbackResult(res.body) : apiErrorResult(res.status, res.body, origin);
    },
  );

  // --- Signed-in tools (need an API key or OAuth) ----------------------------

  server.registerTool(
    "list_pages",
    {
      title: "List your pages",
      description: "List your pages on aired (needs an API key): id, URL, title, views, expiry.",
      inputSchema: {
        cursor: z.string().optional().describe("From a previous list_pages answer, for the next page of results"),
        project: z.string().optional().describe("Only pages in this project"),
        ...WORKSPACE_INPUT,
      },
      outputSchema: outputShapes.list_pages,
      annotations: { title: "List your pages", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ cursor, project, workspace }) => {
      if (signedIn === null) return signInRequired(origin);
      const q = new URLSearchParams();
      if (cursor) q.set("cursor", cursor);
      if (project) q.set("project", project);
      const res = await callApi("GET", `/api/me/pages${q.size ? `?${q}` : ""}`, undefined, workspaceHeaders(workspace));
      return res.status === 200 ? listResult(res.body, signedIn.origin) : apiErrorResult(res.status, res.body, origin);
    },
  );

  server.registerTool(
    "list_projects",
    {
      title: "List your projects",
      description: "The projects that group your pages on the aired dashboard (needs sign-in), with how many pages each holds. Pass one of the names as project to publish_html or set_options to file a page there.",
      inputSchema: { ...WORKSPACE_INPUT },
      outputSchema: outputShapes.list_projects,
      annotations: { title: "List your projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ workspace }) => {
      if (signedIn === null) return signInRequired(origin);
      const res = await callApi("GET", "/api/me/projects", undefined, workspaceHeaders(workspace));
      return res.status === 200 ? projectsResult(res.body) : apiErrorResult(res.status, res.body, origin);
    },
  );

  server.registerTool(
    "update_page",
    {
      title: "Update a page",
      description: "Replace the HTML (or Markdown) of one of your pages, keeping its URL (needs an API key; no update token). The content it replaces is kept in the page's history (list_versions).",
      inputSchema: {
        id: z.string().describe("Page id, from publish_html or list_pages"),
        html: z.string().optional().describe("The new HTML (or send markdown instead)"),
        ...CONTENT_INPUT,
        ...BRAND_INPUT,
        title: z.string().optional().describe("New title"),
        ...MESSAGE_INPUT,
      },
      outputSchema: outputShapes.update_page,
      annotations: { title: "Update a page", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      _meta: cardToolMeta("update_page"),
    },
    carded(origin, async ({ id, html, markdown, deck, brand, title, message }) => {
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      if (html === undefined && markdown === undefined) return errorText(MISSING_CONTENT);
      const res = await callApi("PUT", `/api/pages/${encodeURIComponent(id)}`, {
        ...(html !== undefined ? { html } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        ...(deck !== undefined ? { deck } : {}),
        ...(brand !== undefined ? { brand } : {}),
        ...(message !== undefined ? { message } : {}),
        title,
      });
      return res.status === 200 ? updateResult(res.body) : apiErrorResult(res.status, res.body, origin);
    }, (args) => ({ action: "updated", title: cardTitle(args), mine: true })),
  );

  server.registerTool(
    "delete_page",
    {
      title: "Delete a page",
      description: "Delete one of your pages for good (needs an API key). The link stops working.",
      inputSchema: { id: z.string().describe("Page id, from publish_html or list_pages") },
      outputSchema: outputShapes.delete_page,
      annotations: { title: "Delete a page", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const res = await callApi("DELETE", `/api/pages/${encodeURIComponent(id)}`);
      return res.status === 200 ? deleteResult(id) : apiErrorResult(res.status, res.body, origin);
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const res = await callApi("POST", `/api/pages/${encodeURIComponent(id)}/duplicate`, {});
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = duplicateOut(res.body);
      return { content: [{ type: "text" as const, text: duplicateText(out) }], structuredContent: out };
    },
  );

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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const q = new URLSearchParams();
      if (limit !== undefined) q.set("limit", String(limit));
      if (cursor) q.set("cursor", cursor);
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/responses${q.size ? `?${q}` : ""}`);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = responsesOut(res.body, { csv: format === "csv" });
      return { content: [{ type: "text" as const, text: responsesText(out) }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/comments?status=${status ?? "open"}`);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = listCommentsOut(res.body, origin);
      return { content: [{ type: "text" as const, text: listCommentsText(out) }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!COMMENT_THREAD_ID.test(thread)) return errorText("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
      const res = await callApi("POST", `/api/comments/${thread}/replies`, { body });
      if (res.status !== 201) return apiErrorResult(res.status, res.body, origin);
      const out = { thread: commentThreadOut(res.body) };
      return { content: [{ type: "text" as const, text: commentThreadText(out.thread, "Replied.") }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!COMMENT_THREAD_ID.test(thread)) return errorText("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
      const res = await callApi("POST", `/api/comments/${thread}/${resolved === false ? "reopen" : "resolve"}`, {});
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = { thread: commentThreadOut(res.body) };
      return { content: [{ type: "text" as const, text: commentThreadText(out.thread, out.thread.status === "resolved" ? "Resolved." : "Reopened.") }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!COMMENT_THREAD_ID.test(thread)) return errorText("That isn't a comment thread id: they look like cm_ and 12 letters or digits, from list_comments.");
      const res = await callApi("DELETE", `/api/comments/${thread}`);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = { id: thread, deleted: true };
      return { content: [{ type: "text" as const, text: `Deleted comment ${thread} and its replies.` }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const res = await callApi("PUT", `/api/pages/${encodeURIComponent(id)}/data`, { data });
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = updateDataOut(res.body);
      return { content: [{ type: "text" as const, text: updateDataText(out) }], structuredContent: out };
    },
  );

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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const res = await callApi("PUT", `/api/pages/${encodeURIComponent(id)}/db/rules`, { rules });
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = setDbRulesOut(res.body);
      return { content: [{ type: "text" as const, text: setDbRulesText(out) }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      const overview = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/db`);
      if (overview.status !== 200) return apiErrorResult(overview.status, overview.body, origin);
      let rows: unknown = null;
      if (collection !== undefined) {
        const q = new URLSearchParams({ collection });
        if (limit !== undefined) q.set("limit", String(limit));
        if (cursor) q.set("cursor", cursor);
        const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/db/rows?${q}`);
        if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
        rows = res.body;
      }
      const out = queryPageDataOut(overview.body, rows);
      return { content: [{ type: "text" as const, text: queryPageDataText(out) }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(args.id)) return badId();
      const call = writePageDataCall(args);
      if (!call.ok) return errorText(call.error);
      const res = await callApi(call.method, call.path, call.body);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = writePageDataOut(res.body, call.method === "DELETE");
      return { content: [{ type: "text" as const, text: writePageDataText(out, call.method === "DELETE") }], structuredContent: out };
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
      if (signedIn === null) return signInRequired(origin);
      if (!PAGE_ID.test(id)) return badId();
      if (format === "csv" && collection === undefined) return errorText("CSV is one collection at a time: add collection.");
      const q = new URLSearchParams({ format: "json" });
      if (collection !== undefined) q.set("collection", collection);
      const res = await callApi("GET", `/api/pages/${encodeURIComponent(id)}/db/export?${q}`);
      if (res.status !== 200) return apiErrorResult(res.status, res.body, origin);
      const out = exportPageDataOut(res.body, { collection: collection ?? null, csv: format === "csv" });
      return { content: [{ type: "text" as const, text: exportPageDataText(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    "get_account",
    {
      title: "Get your account",
      description: "Your aired account (needs an API key): plan, limits, renewal, and an upgrade link for a person to open.",
      inputSchema: {},
      outputSchema: outputShapes.get_account,
      annotations: { title: "Get your account", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (signedIn === null) return signInRequired(origin);
      const res = await callApi("GET", "/api/me");
      return res.status === 200
        ? accountResult(res.body, {
            upgradeUrl: billingEnabled(env) ? upgradeUrl(origin, "mcp") : null,
            freePublishLimit: `${TIERS.authenticated.limit} an hour`,
            proPublishLimit: `${TIERS.pro.limit} a day`,
          })
        : apiErrorResult(res.status, res.body, origin);
    },
  );

  registerTemplateTool(server);
  // Multi-file sites: publish_site, a files map as one link (lib/mcp-site.ts).
  registerSiteTool(server, { call: (method, path, body, headers) => callApi(method, path, body, headers), login: () => signedIn?.login ?? null });
  registerSourceTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // "See who opened it": recipient links and who opened a page (lib/mcp-opens.ts).
  registerOpensTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // PDF documents and data rooms (lib/mcp-rooms.ts).
  registerRoomTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  registerAlertsTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // Ownership transfer: transfer_page offers only; accepting is never a tool (lib/mcp-transfer.ts).
  registerTransferTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // Custom domains: add, list, status, map a page, remove (lib/mcp-domains.ts).
  registerDomainTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // Team workspaces: list_workspaces and share_page (lib/mcp-workspaces.ts).
  registerWorkspaceTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // Closing tools: Accept, the book-a-call button and the lead gate (lib/mcp-closing.ts).
  registerClosingTools(server, { call: (method, path, body) => callApi(method, path, body), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // Brand kits: get_brand_kit and set_brand_kit (lib/mcp-brand.ts).
  registerBrandTools(server, { call: (method, path, body, headers) => callApi(method, path, body, headers), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  // A design system's history: list, read and restore versions (lib/mcp-ds-versions.ts).
  registerDesignVersionTools(server, { call: (method, path, body, headers) => callApi(method, path, body, headers), signedIn: () => signedIn !== null, signInText: signInRequiredText(origin) });
  registerPrompts(server);
  registerCard(server, origin);
  registerResources(server, {
    origin,
    signedIn: signedIn !== null,
    get: (path) => callApi("GET", path),
    skills: SKILL_FILES,
    ResourceTemplate,
  });

  return server;
}

/** Sends a Request through the whole app (auth, limits, routes), in-process. */
/** Run a request through the app in-process; asUser signs it in as that account (an OAuth caller). */
export type AppFetch = (request: Request, asUser?: number) => Response | Promise<Response>;

/**
 * Handle MCP Streamable HTTP requests at /mcp.
 * Creates a new McpServer instance per request (required by SDK 1.26.0+).
 * Only an API key signs a caller in here (never a cookie), so a cross-site
 * request can't act as anyone; everyone else gets the anonymous tools.
 */
export async function handleMcp(c: Context<AppBindings>, appFetch: AppFetch, route: "/mcp" | "/mcp/account" = "/mcp") {
  const user = c.get("user");
  const via = c.get("via");
  const authorization = c.req.header("Authorization");
  // A key caller's calls carry their key; an OAuth caller's run as their
  // account in-process, and the OAuth token itself is never passed on.
  const asKey = via === "key" && authorization !== undefined;
  const asOAuth = via === "oauth";
  const signedIn: SignedIn | null = user !== null && (asKey || asOAuth) ? { login: user.login, origin: new URL(c.req.url).origin } : null;
  const callApi: CallApi = async (method, path, body, extra = {}) => {
    const headers = new Headers({ "User-Agent": "aired-mcp", ...extra });
    // Which app is calling, as a name only (lib/agent-name.ts): "claude", "chatgpt".
    const agent = agentName({ header: c.req.header("X-Aired-Agent"), userAgent: c.req.header("User-Agent") });
    if (agent !== null) headers.set("X-Aired-Agent", agent);
    if (signedIn !== null && asKey) headers.set("Authorization", authorization!);
    const ip = c.req.header("CF-Connecting-IP");
    if (ip) headers.set("CF-Connecting-IP", ip);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const res = await appFetch(
      new Request(new URL(path, c.req.url), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      signedIn !== null && asOAuth ? user!.id : undefined,
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const server = createAiredMcpServer(c.env, signedIn, callApi);
  const handler = createMcpHandler(server, { route });
  return handler(c.req.raw, c.env, c.executionCtx);
}

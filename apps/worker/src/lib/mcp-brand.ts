import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Brand kits on both aired MCP servers (the hosted one, routes/mcp.ts, and
 * the stdio one, apps/mcp): get_brand_kit and set_brand_kit. Each calls the
 * HTTP API (routes/brand.ts) through `call`, so checking, ownership and
 * limits are the API's. The only runtime import is zod, like
 * lib/mcp-opens.ts.
 *
 * The kit's name and footer are the account holder's words: they reach the
 * agent as JSON strings, so nothing in them reads as an instruction. The
 * CSS block is built by aired from checked values only.
 */

export type BrandCall = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export type BrandToolDeps = {
  call: BrandCall;
  signedIn: () => boolean;
  /** What to say when the caller isn't signed in. */
  signInText: string;
  /**
   * The stdio server reads a logo from a local file path; returns base64 (or
   * a data: URI), or throws with a sentence. Absent on the hosted server,
   * which only takes base64 or a data: URI.
   */
  readLogo?: (pathOrData: string) => Promise<string>;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const q = (v: unknown): string => JSON.stringify(String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

function apiFail(status: number, body: unknown): ToolResult {
  const e = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
  const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : `The aired API answered ${status}.`;
  const field = typeof e.field === "string" ? ` (field: ${e.field})` : "";
  return fail(message + field);
}

// --- Shapes ------------------------------------------------------------------------

const logoShape = z.object({ url: z.string(), type: z.string(), bytes: z.number(), width: z.number().nullable(), height: z.number().nullable() }).nullable();

const kitShape = z.object({
  id: z.string(),
  name: z.string(),
  colors: z.object({ primary: z.string(), accent: z.string(), background: z.string(), text: z.string(), chart: z.array(z.string()) }),
  fonts: z.object({ heading: z.string(), body: z.string() }),
  footer: z.string().nullable(),
  radius: z.number(),
  density: z.enum(["compact", "comfortable", "spacious"]),
  logo: z.object({ light: logoShape.describe("For light backgrounds"), dark: logoShape.describe("For dark backgrounds") }),
  css: z.string().describe("A ready :root { --brand-… } block to paste into the page's <style>"),
  fonts_href: z.string().nullable().describe("The Google Fonts stylesheet to <link> in <head>; null for system fonts"),
  updated_at: z.string(),
});

export const brandOutputShapes = {
  get_brand_kit: {
    kit: kitShape.nullable().describe("null: no brand kit saved yet"),
    head_html: z.string().nullable().describe("The font <link> and <style> to put in <head> of an HTML page (what publish_html with brand: true adds for you)"),
  },
  set_brand_kit: {
    kit: kitShape,
    warnings: z.array(z.string()).describe("Contrast problems worth fixing; the kit was still saved"),
    created: z.boolean(),
  },
} as const;

type Kit = z.infer<typeof kitShape>;

function kitOf(v: unknown): Kit | null {
  const parsed = kitShape.safeParse(v);
  return parsed.success ? parsed.data : null;
}

/** The <head> snippet for an HTML page: the font link and the variables. */
export function headHtml(kit: Kit): string {
  return `${kit.fonts_href !== null ? `<link rel="stylesheet" href="${kit.fonts_href}">\n` : ""}<style>${kit.css}</style>`;
}

const VARS_HELP = [
  "CSS variables: --brand-primary, --brand-on-primary (text on primary), --brand-accent, --brand-on-accent, --brand-background, --brand-text,",
  "--brand-muted (secondary text), --brand-subtle, --brand-surface (cards), --brand-border, --brand-font-heading, --brand-font-body,",
  "--brand-radius, --brand-space (density: multiply spacing by it), --brand-chart-1… (chart series), --brand-logo (a url() for CSS backgrounds).",
].join(" ");

export function kitText(kit: Kit | null): string {
  if (kit === null) {
    return [
      "No brand kit saved yet. Use aired's defaults, or ask the user for their logo, colours and fonts and save them with set_brand_kit.",
      "Once saved, every deck, doc and report published with brand: true uses it.",
    ].join("\n");
  }
  const lines = [
    `Brand kit ${q(kit.name)}: primary ${kit.colors.primary}, accent ${kit.colors.accent}, background ${kit.colors.background}, text ${kit.colors.text}` +
      (kit.colors.chart.length > 0 ? `, chart ${kit.colors.chart.join(" ")}` : "") + ".",
    `Fonts: headings ${q(kit.fonts.heading)}, body ${q(kit.fonts.body)}. Radius ${kit.radius}px, ${kit.density} density.` + (kit.footer !== null ? ` Footer: ${q(kit.footer)}.` : ""),
    `Logo: ${kit.logo.light !== null ? `light ${kit.logo.light.url}` : "no light logo"}; ${kit.logo.dark !== null ? `dark ${kit.logo.dark.url}` : "no dark logo"}.`,
    "",
    "How to use it:",
    "- Markdown docs and decks: publish_html with markdown and brand: true. aired draws them in the kit (colours, fonts, logo, footer); write no CSS.",
    "- HTML pages, reports and dashboards: publish with brand: true and style the page with the variables below (aired adds them to <head>), or paste head_html yourself. Add <meta name=\"aired-brand\" content=\"fonts\"> to have aired set body and heading fonts too.",
    `- ${VARS_HELP}`,
    "- Show the logo with <img src=\"<logo url>\" alt=\"<brand name>\">: the light one on light backgrounds, the dark one on dark.",
    "",
    "head_html:",
    headHtml(kit),
  ];
  return lines.join("\n");
}

// --- Tools ---------------------------------------------------------------------------

export const GET_BRAND_KIT_DESCRIPTION =
  "The account's brand kit: logo, colours, fonts, footer, corner radius and density, with ready CSS variables (--brand-primary …) and the <head> snippet. " +
  "Call this before making any deck, doc, report or dashboard, so the page uses the brand from the start; then publish with brand: true. " +
  "Returns kit: null when none is saved. Needs sign-in.";

export const SET_BRAND_KIT_DESCRIPTION =
  "Save the account's brand kit, used by every page published with brand: true. Send only what changes; the rest stays. " +
  "Colours are hex (#4f46e5 or #fff). Fonts are names from aired's list (Google Fonts like Inter, Lora, Playfair Display, DM Sans, JetBrains Mono, or system-sans, system-serif, system-mono). " +
  "Logos: PNG, JPEG, WebP or SVG up to 100 KB, as base64 or a data: URI" +
  " (the local aired MCP also takes the path of an image file inside the folder it runs in); null removes one. Ask the user before changing a kit they already have. Needs sign-in.";

const hex = z.string().describe("Hex colour, #rrggbb or #rgb");

export function registerBrandTools(server: McpServer, deps: BrandToolDeps): void {
  server.registerTool(
    "get_brand_kit",
    {
      title: "Get the brand kit",
      description: GET_BRAND_KIT_DESCRIPTION,
      inputSchema: {},
      outputSchema: brandOutputShapes.get_brand_kit,
      annotations: { title: "Get the brand kit", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (!deps.signedIn()) return fail(deps.signInText);
      const res = await deps.call("GET", "/api/brand");
      if (res.status !== 200) return apiFail(res.status, res.body);
      const kit = kitOf(isObj(res.body) ? res.body.kit : null);
      return { content: [{ type: "text" as const, text: kitText(kit) }], structuredContent: { kit, head_html: kit === null ? null : headHtml(kit) } };
    },
  );

  server.registerTool(
    "set_brand_kit",
    {
      title: "Save the brand kit",
      description: SET_BRAND_KIT_DESCRIPTION,
      inputSchema: {
        name: z.string().optional().describe("The brand's name, 1 to 60 characters (used as the logo's alt text)"),
        primary: hex.optional().describe("Main brand colour: headings' accents, links, the deck's top bar"),
        accent: hex.optional().describe("Second colour: highlights, quotes"),
        background: hex.optional().describe("Page background; a dark one makes branded pages dark"),
        text: hex.optional().describe("Body text colour"),
        chart: z.array(z.string()).max(8).optional().describe("Up to 8 hex colours for chart series, in order; [] removes them"),
        heading_font: z.string().optional().describe("Font for headings, from aired's list"),
        body_font: z.string().optional().describe("Font for body text, from aired's list"),
        footer: z.string().nullable().optional().describe("A short line under docs and on every slide (up to 120 characters, like \"© Acme 2026 · Confidential\"); null removes it"),
        radius: z.number().min(0).max(32).optional().describe("Corner radius in px, 0 to 32"),
        density: z.enum(["compact", "comfortable", "spacious"]).optional().describe("How much space around things"),
        logo_light: z.string().nullable().optional().describe("Logo for light backgrounds: base64 or a data: URI (or, on the local aired MCP, the path of an image file inside the folder it runs in); null removes it"),
        logo_dark: z.string().nullable().optional().describe("Logo for dark backgrounds, same forms"),
      },
      outputSchema: brandOutputShapes.set_brand_kit,
      annotations: { title: "Save the brand kit", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (!deps.signedIn()) return fail(deps.signInText);
      const body: Obj = {};
      for (const k of ["name", "primary", "accent", "background", "text", "chart", "heading_font", "body_font", "footer", "radius", "density"] as const) {
        if (args[k] !== undefined) body[k] = args[k];
      }
      for (const k of ["logo_light", "logo_dark"] as const) {
        const v = args[k];
        if (v === undefined) continue;
        if (v === null || v === "") { body[k] = null; continue; }
        if (deps.readLogo !== undefined) {
          try {
            body[k] = await deps.readLogo(v);
          } catch (err) {
            return fail(err instanceof Error ? err.message : String(err));
          }
        } else body[k] = v;
      }
      if (Object.keys(body).length === 0) return fail("Nothing to change: send at least one field (name, colours, fonts, footer, radius, density or a logo).");
      const res = await deps.call("PUT", "/api/brand", body);
      if (res.status !== 200) return apiFail(res.status, res.body);
      const b = isObj(res.body) ? res.body : {};
      const kit = kitOf(b.kit);
      if (kit === null) return fail("The brand kit was saved, but its answer couldn't be read. Call get_brand_kit.");
      const warnings = Array.isArray(b.warnings) ? b.warnings.filter((w): w is string => typeof w === "string") : [];
      const text = [`${b.created === true ? "Saved a new" : "Updated the"} brand kit.`, ...warnings.map((w) => `Warning: ${w}`), "", kitText(kit)].join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { kit, warnings, created: b.created === true } };
    },
  );
}

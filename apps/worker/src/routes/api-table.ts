import type { Hono } from "hono";
import type { AppBindings } from "../types.js";
import { admin } from "./admin.ts";
import { billing } from "./billing.js";
import { keys } from "./keys.js";
import { analytics } from "./analytics.ts";
import { favicon } from "./favicon.ts";
import { me } from "./me.js";
import { pageTools } from "./page-tools.ts";
import { responses } from "./responses.ts";
import { sources } from "./sources.ts";
import { pageDbOwner } from "./page-db-owner.ts";
import { versions } from "./versions.ts";
import { slides } from "./slides.ts";
import { comments } from "./comments.ts";
import { closing } from "./closing.ts";
import { openapi } from "./openapi.ts";
import { oembed } from "./oembed.ts";
import { api } from "./api.js";
import { report } from "./report.js";
import { siteEvent } from "./site-event.js";
import { pdf } from "./pdf.ts";
import { exportsRouter } from "./exports.ts";
import { access } from "./access.ts";
import { library } from "./library.ts";
import { opensApi } from "./opens.ts";
import { brand } from "./brand.ts";
import { designSystems } from "./design-systems.ts";
import { designSystemVersions } from "./ds-versions.ts";
import { designFiles } from "./design-files.ts";
import { designComponents } from "./design-components.ts";
import { upgradePrompts } from "./upgrade-prompts.ts";
import { thumbnail } from "./thumbnail.ts";
import { transfers } from "./transfers.ts";
import { sites } from "./sites.ts";
import { documentsApi } from "./documents.ts";
import { roomsApi } from "./rooms.ts";
import { galleryApi } from "./gallery.ts";
import { domains } from "./domains.ts";
import { workspaces } from "./workspaces.ts";
import { business } from "./business.ts";
import { alertsApi } from "./alerts.ts";

type Router = Hono<AppBindings>;

/**
 * Every router that answers /api paths, in the order index.ts mounts them:
 * the longer prefixes first, so /api/me/keys matches before /api/me and
 * /api/billing before /api. The OpenAPI test (test/openapi.test.ts) reads
 * the routes from here, so a route added to any of these needs its spec
 * entry (lib/openapi.ts).
 */
const API_MOUNTS: ReadonlyArray<readonly [string, Router]> = [
  // Operator endpoints, off unless ADMIN_TOKEN is set (routes/admin.ts).
  ["/api/admin", admin],
  ["/api/billing", billing],
  ["/api/me/keys", keys],
  ["/api/me/analytics", analytics],
  ["/api/favicon", favicon],
  // The brand kit (/api/brand...) and its public logos (/brand/:kit/:variant),
  // full paths in the router itself (routes/brand.ts).
  ["/", brand],
  // Live components (/api/design-systems/:slug/components..., their previews and
  // files under /ds/:key/..., and React at /vendor/react/...), before the design
  // systems router (routes/design-components.ts).
  ["/", designComponents],
  // Design systems (/api/design-systems...) and their brand books (/ds/:key...),
  // full paths in the router itself (routes/design-systems.ts).
  ["/", designSystems],
  // A design system's history (/api/design-systems/:slug/versions...), routes/ds-versions.ts.
  ["/", designSystemVersions],
  // A design system's file store (/api/design-systems/:slug/files...), its
  // book files (/ds/:key/files/...) and public fonts (/brand/:kit/fonts/...).
  ["/", designFiles],
  // Pins, projects and "Shared with you" (/api/me/...) and duplicate: before
  // /api/me, so its own sign-in check answers in the API's error shape.
  ["/api", library],
  // Team workspaces (/api/workspaces...) and page shares (/api/pages/:id/shares).
  // Business: domains, join requests, audit log, SSO (/api/workspaces/:ws/...) and the
  // WorkOS Directory Sync webhook. Before workspaces, so /api/workspaces/joinable isn't read as a slug.
  ["/api", business],
  ["/api", workspaces],
  // Slack, webhooks and the digest (/api/me/alerts..., /api/me/digest) and the
  // reading map (/api/pages/:id/reading): before /api/me, like library (routes/alerts.ts).
  ["/api", alertsApi],
  ["/api/me", me],
  ["/api", pageTools],
  // Custom thumbnails (/api/pages/:id/thumbnail) and ownership transfers (/api/transfers...).
  ["/api", thumbnail],
  ["/api", transfers],
  // PDF documents (/api/documents) and data rooms (/api/rooms...).
  ["/api", documentsApi],
  ["/api", roomsApi],
  // "Show in gallery" and the gallery's Report button (routes/gallery.ts).
  ["/api", galleryApi],
  // Custom domains (/api/domains...), routes/domains.ts.
  ["/api", domains],
  ["/api", slides],
  // "See who opened it": opens, recipient links and alerts (routes/opens.ts).
  ["/api", opensApi],
  ["/api", comments],
  // Closing tools: Accept, the CTA button and the lead gate, the owner's side (routes/closing.ts).
  ["/api", closing],
  ["/api", responses],
  ["/api", sources],
  ["/api", pageDbOwner],
  ["/api", oembed],
  ["/api", versions],
  ["/api", openapi],
  ["/api", api],
  // Multi-file sites: POST /api/sites, PUT /api/pages/:id/site, GET /api/pages/:id/files.
  ["/api", sites],
  ["/api", report],
  ["/api", siteEvent],
  ["/api", upgradePrompts],
];

/**
 * Routers mounted at the root that answer some /api paths besides their
 * site paths: PDF export (POST /api/pages/:id/pdf), the other exports
 * (POST /api/pages/:id/export, routes/exports.ts) and "only these people"
 * (GET /api/pages/:id/access). index.ts mounts them after the dashboard and
 * presenter routes, where they've always been.
 */
const MIXED_MOUNTS: ReadonlyArray<readonly [string, Router]> = [
  ["/", pdf],
  ["/", exportsRouter],
  ["/", access],
];

export function mountApi(app: Router): void {
  for (const [prefix, router] of API_MOUNTS) app.route(prefix, router);
}

export function mountMixed(app: Router): void {
  for (const [prefix, router] of MIXED_MOUNTS) app.route(prefix, router);
}

export type ApiRoute = { method: string; path: string };

const join = (prefix: string, path: string): string => {
  const p = prefix.replace(/\/$/, "");
  return path === "/" ? p || "/" : p + path;
};

let cached: ApiRoute[] | null = null;

/**
 * Every /api route as METHOD and Hono path (/api/pages/:id), from the
 * routers themselves. Middleware entries (`use`, method ALL) aren't routes.
 */
export function apiRoutes(): ApiRoute[] {
  if (cached !== null) return cached;
  const seen = new Set<string>();
  const out: ApiRoute[] = [];
  for (const [prefix, router] of [...API_MOUNTS, ...MIXED_MOUNTS]) {
    for (const r of router.routes) {
      if (r.method === "ALL") continue;
      const path = join(prefix, r.path);
      if (path !== "/api" && !path.startsWith("/api/")) continue;
      const key = `${r.method} ${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ method: r.method, path });
    }
  }
  cached = out;
  return out;
}

const patternCache = new Map<string, RegExp>();
function pattern(path: string): RegExp {
  let re = patternCache.get(path);
  if (re === undefined) {
    const body = path
      .split("/")
      .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg === "*" ? ".*" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/");
    re = new RegExp(`^${body}/?$`);
    patternCache.set(path, re);
  }
  return re;
}

/** The methods some /api route takes at this path (GET also answers HEAD), or none. */
export function allowedMethods(path: string): string[] {
  const methods = new Set<string>();
  for (const r of apiRoutes()) if (pattern(r.path).test(path)) methods.add(r.method);
  return [...methods];
}

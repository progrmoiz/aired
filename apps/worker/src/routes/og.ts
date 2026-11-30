import { Hono } from "hono";
import type { AppBindings } from "../types.js";
import { parseMetadata } from "@aired/core";
import { pageViewCounts, viewCountOf } from "../lib/view-counts.ts";
import { cardTitle, isGated } from "../lib/public-meta.ts";
import { roomRules } from "../lib/rooms-store.ts";
import { SHOT_CONTENT_TYPE, ogCacheControl, shotAllowed, shotKey, versionFromEtag } from "../lib/og-shot.js";
import { imageVersion, thumbHeaders, thumbKey } from "../lib/thumbnail.ts";

const og = new Hono<AppBindings>();

/** The card's expiry line: days, else hours, else minutes; "Expired" only once it has. */
export function expiresInText(msLeft: number): string {
  if (!Number.isFinite(msLeft) || msLeft <= 0) return "Expired";
  const days = Math.floor(msLeft / 86_400_000);
  if (days >= 1) return `Expires in ${days}d`;
  const hours = Math.floor(msLeft / 3_600_000);
  if (hours >= 1) return `Expires in ${hours}h`;
  return `Expires in ${Math.max(1, Math.floor(msLeft / 60_000))}m`;
}

// GET /og/:id — the page's link-preview image: its screenshot when there is
// one (lib/og-shot.ts), else a title card drawn as SVG.
og.get("/og/:id", async (c) => {
  const id = c.req.param("id");

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const metadata = raw === null ? null : parseMetadata(raw);

  // Only a live page that may have one gets its screenshot or custom
  // thumbnail: a deleted or expired page's file can outlive it in R2 until
  // the sweep, and a page with a PIN, a list of people or a view limit keeps
  // the card whatever its owner set (lib/thumbnail.ts).
  // A page locked to data rooms (routes/rooms.ts) keeps the card too: its screenshot would show it to anyone.
  const lockedToRooms = metadata !== null && metadata.ownerId !== null && (await roomRules(c.env.DB, id, Date.now()).then((r) => r.roomOnly, () => true));
  if (metadata !== null && !lockedToRooms && shotAllowed(metadata, Date.now())) {
    const thumb = metadata.thumb ?? null;
    const asked = c.req.query("v");
    if (thumb !== null && thumb.kind === "upload") {
      const up = await c.env.PAGES_BUCKET.get(thumbKey(id));
      // Only the file this version names: a stale one (a reset racing a read) shows the card.
      if (up !== null && up.customMetadata?.v === thumb.v) {
        return new Response(up.body, {
          headers: thumbHeaders(thumb.type, ogCacheControl("shot", asked !== undefined && asked === imageVersion("", thumb))),
        });
      }
    }
    const shot = thumb !== null && thumb.kind === "upload" ? null : await c.env.PAGES_BUCKET.get(shotKey(id));
    // A shot of an earlier moment (or the automatic one, after a moment was chosen) isn't this one.
    const wanted = thumb !== null && thumb.kind === "moment" ? thumb.v : "";
    if (shot !== null && (shot.customMetadata?.thumb ?? "") === wanted) {
      const shotVersion = shot.customMetadata?.html ? imageVersion(versionFromEtag(shot.customMetadata.html), thumb) : null;
      return new Response(shot.body, {
        headers: {
          "Content-Type": SHOT_CONTENT_TYPE,
          "Cache-Control": ogCacheControl("shot", asked !== undefined && asked === shotVersion),
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  }

  let title = "Untitled";
  let views: number | null = 0;
  let expiryText = "";

  if (metadata) {
    // A PIN-protected page's card shows neither its title nor its views
    // (lib/public-meta.ts).
    // A page locked to data rooms is gated like a PIN page: no title, no views.
    const gatedAs = lockedToRooms ? { ...metadata, pin: metadata.pin ?? "room" } : metadata;
    title = cardTitle(gatedAs);
    views = isGated(gatedAs) ? null : metadata.readCount;
    if (views !== null) {
      try {
        views = viewCountOf(await pageViewCounts(c.env.DB, [id]), id, metadata.readCount);
      } catch {
        // The card still draws, with the count frozen in KV.
      }
    }
    if (metadata.permanent) {
      expiryText = "Permanent";
    } else if (metadata.expiresAt) {
      expiryText = expiresInText(new Date(metadata.expiresAt).getTime() - Date.now());
    }
  }

  // Truncate title
  const maxLen = 40;
  const displayTitle =
    title.length > maxLen ? title.slice(0, maxLen - 1) + "..." : title;

  const svg = renderOgSvg({
    title: escapeXml(displayTitle),
    views,
    expiryText,
    id,
  });

  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": ogCacheControl("card", false),
    },
  });
});

function renderOgSvg(opts: {
  title: string;
  /** null: a PIN-protected page, whose views aren't shown. */
  views: number | null;
  expiryText: string;
  id: string;
}): string {
  const { title, views, expiryText, id } = opts;
  const viewsText = views === null ? "PIN required" : `${views} view${views !== 1 ? "s" : ""}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="glow" cx="80%" cy="45%" r="45%">
      <stop offset="0%" stop-color="#7c6aef" stop-opacity="0.12"/>
      <stop offset="60%" stop-color="#7c6aef" stop-opacity="0.03"/>
      <stop offset="100%" stop-color="#0a0a0b" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="1200" height="630" fill="#0a0a0b"/>
  <rect width="1200" height="630" fill="url(#glow)"/>

  <!-- Broadcast beacon -->
  <g transform="translate(820, 100) scale(8)">
    <circle cx="9" cy="23" r="3.5" fill="#7c6aef" opacity="0.4"/>
    <path d="M9 13 A10 10 0 0 1 19 23" fill="none" stroke="#7c6aef" stroke-width="2.5" stroke-linecap="round" opacity="0.3"/>
    <path d="M9 6 A17 17 0 0 1 26 23" fill="none" stroke="#7c6aef" stroke-width="2.5" stroke-linecap="round" opacity="0.18"/>
  </g>

  <!-- Page title — large and bold -->
  <text x="100" y="220" font-family="system-ui, -apple-system, sans-serif" font-size="80" font-weight="600" fill="#ededef" letter-spacing="-0.03em">${title}</text>

  <!-- Meta row -->
  <text x="104" y="280" font-family="system-ui, -apple-system, sans-serif" font-size="28" fill="#8a8a8e">
    <tspan>${viewsText}</tspan>
    <tspan dx="16" fill="#56565a">·</tspan>
    <tspan dx="16">${expiryText}</tspan>
  </text>

  <!-- URL bar -->
  <rect x="100" y="340" width="560" height="62" rx="10" fill="#111113" stroke="#222225" stroke-width="1.5"/>
  <text x="132" y="380" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" fill="#56565a">aired.sh/p/</text>
  <text x="350" y="380" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" fill="#7c6aef">${id}</text>

  <!-- Branding bottom right -->
  <text x="1100" y="580" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="500" fill="#7c6aef" text-anchor="end">aired.sh</text>
</svg>`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export { og };

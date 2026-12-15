/**
 * Video help on aired.sh: the "Now send it" demo episodes, written into the
 * static pages from one data file, apps/web/videos.json.
 *
 * Each page marks where a video goes with a comment pair, and this script
 * fills in what's between them:
 *
 *   <!-- video:block 2 -->…<!-- /video -->       the player under a guide's intro
 *   <!-- video:ld 2 -->…<!-- /video -->          its VideoObject data, in <head>
 *   <!-- video:row 0 1 2 … -->…<!-- /video -->   the thumbnails on /guides
 *   <!-- video:strip 1 0 5 … -->…<!-- /video --> the "Watch how" strip on the home page
 *
 * Run after editing videos.json or a marker (test/video-help.test.ts fails
 * until you do):
 *
 *   node --experimental-strip-types apps/worker/scripts/video-help.ts
 *
 * Nothing loads from YouTube until someone clicks: the thumbnails are
 * self-hosted (apps/web/img/demos/), and apps/web/video-help.js swaps in the
 * youtube-nocookie player on click.
 *
 * Go-live: an episode that isn't public yet shows "Video unavailable", so
 * every element tied to one carries data-vh-live (its go-live time, UTC). A
 * one-line gate script after each region removes the ones whose time hasn't
 * come, before the page paints, by the visitor's clock; video-help.js runs
 * the same check again once the page has loaded. GRACE_MS allows for
 * YouTube taking a few minutes to flip a scheduled video to public.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Episode = {
  ep: number;
  id: string;
  title: string;
  short: string;
  seconds: number;
  live: string;
  tryIn: string | null;
  try: string;
  copy: boolean;
  pro: boolean;
  guides: string[];
  summary: string;
  thumbAlt: string;
};

const ORIGIN = "https://aired.sh";
export const GRACE_MS = 10 * 60 * 1000;
const web = new URL("../../web/", import.meta.url);

export function loadEpisodes(json = readFileSync(new URL("videos.json", web), "utf8")): Episode[] {
  return (JSON.parse(json) as { episodes: Episode[] }).episodes;
}

/** "0:58", "1:03": whole seconds, rounded down, as YouTube shows them. */
export function clock(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "PT58S", "PT1M3S": ISO 8601, for VideoObject.duration. */
export function isoDuration(seconds: number): string {
  const s = Math.floor(seconds);
  return `PT${s >= 60 ? `${Math.floor(s / 60)}M` : ""}${s % 60 ? `${s % 60}S` : ""}`;
}

/** "58 seconds", "1 minute 3 seconds": for labels a screen reader reads. */
function spoken(seconds: number): string {
  const s = Math.floor(seconds);
  const m = Math.floor(s / 60);
  const parts = [];
  if (m) parts.push(`${m} minute${m === 1 ? "" : "s"}`);
  if (s % 60) parts.push(`${s % 60} second${s % 60 === 1 ? "" : "s"}`);
  return parts.join(" ");
}

export const watchUrl = (e: Episode) => `https://www.youtube.com/watch?v=${e.id}`;
export const embedUrl = (e: Episode) => `https://www.youtube-nocookie.com/embed/${e.id}`;
export const thumb = (e: Episode, w: 480 | 960) => `/img/demos/ep${e.ep}-${w}.webp`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Removes every [data-vh-live] element parsed so far whose time hasn't come.
 * No "<" inside, so simple HTML parsers (happy-dom in guide-md.ts) don't read a tag.
 */
export const GATE = `<script>document.querySelectorAll("[data-vh-live]").forEach(function(e){Date.parse(e.getAttribute("data-vh-live"))+${GRACE_MS}>Date.now()&&e.remove()})</script>`;

const PLAY = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a.6.6 0 0 0 .9.5l10.4-6.5a.6.6 0 0 0 0-1L8.9 5a.6.6 0 0 0-.9.5z"/></svg>`;
const OUT = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>`;
const PRO = `<em class="vh-pro">Pro</em>`;

/** The Try-it sentence, its Copy button and "Watch on YouTube". The pop-up builds the same in video-help.js. */
function caption(e: Episode): string {
  const label = e.tryIn ? `Try it in ${e.tryIn}` : "Try it";
  const copy = e.copy ? `<button type="button" class="vh-copy" aria-label="Copy the prompt">Copy</button>` : "";
  return `<figcaption class="vh-cap">`
    + `<div class="vh-try"><span class="vh-k">${label}</span><q class="vh-q">${esc(e.try)}</q>${copy}</div>`
    + `<p class="vh-meta"><span class="vh-t">${esc(e.title)}${e.pro ? ` ${PRO}` : ""}</span><a class="vh-yt" href="${watchUrl(e)}" target="_blank" rel="noopener">Watch on YouTube${OUT}</a></p>`
    + `</figcaption>`;
}

function figure(e: Episode, sizes: string): string {
  return `<figure class="vh" data-vh-live="${e.live}">`
    + `<div class="vh-media">`
    + `<img src="${thumb(e, 960)}" srcset="${thumb(e, 480)} 480w, ${thumb(e, 960)} 960w" sizes="${sizes}" width="960" height="540" alt="Video thumbnail: ${esc(e.thumbAlt)}" decoding="async" />`
    + `<button type="button" class="vh-play" data-vh-id="${e.id}" data-vh-title="${esc(e.title)}" aria-label="Play the video: ${esc(e.title)}, ${spoken(e.seconds)}"><span class="vh-go">${PLAY}</span><span class="vh-len">${clock(e.seconds)}</span></button>`
    + `</div>`
    + caption(e)
    + `</figure>`;
}

/** One player under a guide's intro, or two side by side. */
export function block(eps: Episode[]): string {
  const sizes = eps.length > 1 ? "(max-width: 760px) calc(100vw - 48px), 352px" : "(max-width: 760px) calc(100vw - 48px), 720px";
  const inner = eps.map((e) => figure(e, sizes)).join("\n");
  return `<div class="vh-block${eps.length > 1 ? " vh-two" : ""}">\n${inner}\n</div>\n${GATE}`;
}

/** VideoObject structured data, one script per episode so each is gated on its own. */
export function ld(eps: Episode[]): string {
  return eps.map((e) => {
    const data = {
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: e.title,
      description: e.summary,
      thumbnailUrl: [`${ORIGIN}${thumb(e, 960)}`, `${ORIGIN}${thumb(e, 480)}`],
      uploadDate: e.live,
      duration: isoDuration(e.seconds),
      embedUrl: embedUrl(e),
    };
    return `<script type="application/ld+json" data-vh-live="${e.live}">\n${JSON.stringify(data, null, 2)}\n</script>`;
  }).join("\n");
}

/**
 * A thumbnail card. With a guide page it links there; without one (or on
 * the home page, `popup`), it opens the pop-up player, and falls back to
 * YouTube when scripts are off.
 */
function card(e: Episode, popup: boolean): string {
  const guide = popup ? undefined : e.guides[0];
  const attrs = guide
    ? `href="/${guide}"`
    : `href="${watchUrl(e)}" data-vh="${e.ep}" aria-haspopup="dialog" target="_blank" rel="noopener"`;
  const where = guide ? "Watch in the guide" : "Watch now";
  return `<li data-vh-live="${e.live}"><a class="vh-card" ${attrs}>`
    + `<span class="vh-thumb"><img src="${thumb(e, 480)}" width="480" height="270" alt="${esc(e.thumbAlt)}" loading="lazy" decoding="async" /><span class="vh-go sm" aria-hidden="true">${PLAY}</span><span class="vh-len" aria-hidden="true">${clock(e.seconds)}</span></span>`
    + `<b>${esc(e.short)}${e.pro ? ` ${PRO}` : ""}</b>`
    + `<span class="vh-sub"><span class="vh-sr">${spoken(e.seconds)}. </span>${where}<span aria-hidden="true"> →</span></span>`
    + `</a></li>`;
}

export function row(eps: Episode[], popup = false): string {
  return `<ul class="vh-row" role="list">\n${eps.map((e) => card(e, popup)).join("\n")}\n</ul>\n${GATE}`;
}

const MARK = /<!-- video:(block|ld|row|strip)((?: \d+)+) -->[\s\S]*?<!-- \/video -->/g;

/** The page with every video region filled in from the data. */
export function render(html: string, episodes: Episode[] = loadEpisodes()): string {
  const byEp = new Map(episodes.map((e) => [e.ep, e]));
  return html.replace(MARK, (_m, kind: string, args: string) => {
    const eps = args.trim().split(" ").map((n) => {
      const e = byEp.get(Number(n));
      if (!e) throw new Error(`video:${kind}: no episode ${n} in videos.json`);
      return e;
    });
    const body = kind === "block" ? block(eps) : kind === "ld" ? ld(eps) : kind === "row" ? row(eps) : row(eps, true);
    return `<!-- video:${kind}${args} -->\n${body}\n<!-- /video -->`;
  });
}

/** Every site page that has video markers (the dashboard is built separately). */
export function pagesWithVideo(): string[] {
  return readdirSync(web).filter((f) => f.endsWith(".html") && f !== "dashboard.html" && readFileSync(new URL(f, web), "utf8").includes("<!-- video:"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const episodes = loadEpisodes();
  for (const f of pagesWithVideo()) {
    const before = readFileSync(new URL(f, web), "utf8");
    const after = render(before, episodes);
    if (after !== before) {
      writeFileSync(new URL(f, web), after);
      console.log(`wrote apps/web/${f}`);
    }
  }
}

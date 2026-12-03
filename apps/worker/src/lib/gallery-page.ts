/**
 * The HTML of /gallery and /trending (routes/gallery.ts): the site's header
 * and footer (apps/web/site.css), a grid of listed pages with their link
 * preview image, title, views and hearts, and a Report button on each.
 *
 * Every title is escaped; the only data in the page comes from listed pages
 * (lib/gallery.ts). No imports, so tests load it directly.
 */

import type { Cursor, GalleryItem } from "./gallery.ts";

export type GalleryView = "new" | "trending";

export type GalleryPageInput = {
  origin: string;
  view: GalleryView;
  items: GalleryItem[];
  next: Cursor | null;
  /** A later page (?after=): not indexed, no "Add yours" intro. */
  paged: boolean;
  now: number;
  failed?: boolean;
};

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** "3 hours ago", "2 days ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 3600) return "just now";
  const h = Math.round(s / 3600);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d} day${d === 1 ? "" : "s"} ago`;
  const m = Math.round(d / 30);
  return `${m} month${m === 1 ? "" : "s"} ago`;
}

const HEART = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14s-5.5-3.2-5.5-7.2A3 3 0 0 1 8 4.6a3 3 0 0 1 5.5 2.2C13.5 10.8 8 14 8 14z" fill="currentColor"/></svg>`;
const EYE = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>`;

function card(it: GalleryItem, now: number): string {
  const title = it.title && it.title.trim() !== "" ? it.title.trim() : "Untitled page";
  const id = encodeURIComponent(it.id);
  return `<li class="gl-card">
  <a class="gl-link" href="/p/${id}">
    <span class="gl-thumb"><img src="/og/${id}" alt="" width="1200" height="630" loading="lazy" decoding="async"></span>
    <b class="gl-title">${esc(title)}</b>
  </a>
  <div class="gl-meta">
    <span title="Views">${EYE}${count(it.views, "view", "views")}</span>
    <span title="Hearts">${HEART}${it.hearts.toLocaleString("en-US")}<span class="sr"> ${it.hearts === 1 ? "heart" : "hearts"}</span></span>
    <span class="gl-when">${ago(now - it.onAt)}</span>
    <button type="button" class="gl-report" data-id="${esc(it.id)}" aria-label="Report ${esc(title)}">Report</button>
  </div>
</li>`;
}

const STYLE = `<style>
  .gl-tabs { display: flex; gap: 6px; margin: 20px 0 8px; flex-wrap: wrap; }
  .gl-tabs a { padding: 7px 14px; border-radius: 999px; border: 1px solid var(--border); text-decoration: none; color: inherit; font-weight: 500; font-size: 14px; }
  .gl-tabs a[aria-current="page"] { background: var(--btn); color: var(--bg); border-color: transparent; }
  .gl-grid { list-style: none; padding: 0; margin: 24px 0 40px; display: grid; gap: 20px; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  .gl-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .gl-link { display: flex; flex-direction: column; gap: 10px; text-decoration: none; color: inherit; border-radius: 12px; }
  .gl-link:focus-visible { outline: 2px solid #4dabf7; outline-offset: 4px; }
  .gl-thumb { display: block; aspect-ratio: 1200 / 630; border-radius: 12px; overflow: hidden; border: 1px solid var(--border); background: var(--surface); }
  .gl-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; transition: transform 200ms ease; }
  .gl-link:hover .gl-thumb img { transform: scale(1.02); }
  .gl-title { font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .gl-meta { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 13px; color: var(--text-2); }
  .gl-meta > span { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
  .gl-meta svg { width: 14px; height: 14px; }
  .gl-meta span[title="Hearts"] svg { color: #e5484d; }
  .gl-report { margin-left: auto; background: none; border: 0; padding: 4px 2px; font: inherit; color: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; opacity: 0.8; }
  .gl-report:hover, .gl-report:focus-visible { opacity: 1; }
  .gl-empty { padding: 48px 24px; border: 1px dashed var(--border); border-radius: 12px; text-align: center; margin: 24px 0 40px; }
  .gl-more { margin: 0 0 48px; }
  .gl-add { margin: 8px 0 0; font-size: 15px; }
  .gl-add a { text-decoration: underline; text-underline-offset: 3px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  dialog.gl-dialog { margin: auto; background: var(--bg); color: var(--text-1); border: 1px solid var(--border); border-radius: 14px; padding: 22px; max-width: 380px; width: calc(100% - 32px); }
  dialog.gl-dialog::backdrop { background: rgba(10, 10, 11, 0.4); }
  .gl-dialog fieldset { border: 0; padding: 0; margin: 12px 0 18px; display: grid; gap: 8px; }
  .gl-dialog label { display: flex; gap: 8px; align-items: center; }
  .gl-dialog .row { display: flex; gap: 8px; justify-content: flex-end; }
  .gl-dialog button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: none; color: inherit; cursor: pointer; }
  .gl-dialog button[type="submit"] { background: var(--btn); color: var(--bg); border-color: transparent; }
  @media (prefers-reduced-motion: reduce) { .gl-thumb img { transition: none; } }
</style>`;

const SCRIPT = `<script>
(function(){
  var dlg = document.getElementById('gl-report');
  if (!dlg || !dlg.showModal) return;
  var form = dlg.querySelector('form'), note = dlg.querySelector('[data-note]'), current = null;
  document.addEventListener('click', function(e){
    var b = e.target.closest && e.target.closest('.gl-report');
    if (!b) return;
    current = b.getAttribute('data-id'); note.textContent = ''; form.reset(); dlg.showModal();
  });
  dlg.querySelector('[data-cancel]').addEventListener('click', function(){ dlg.close(); });
  form.addEventListener('submit', function(e){
    e.preventDefault();
    var r = form.querySelector('input[name=reason]:checked');
    if (!r || !current) { note.textContent = 'Pick a reason.'; return; }
    note.textContent = 'Sending…';
    fetch('/api/gallery/' + encodeURIComponent(current) + '/report', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Aired-Request': '1' }, body: JSON.stringify({ reason: r.value }) })
      .then(function(res){ note.textContent = res.ok ? 'Thanks. We\\'ll take a look.' : res.status === 429 ? 'Too many reports. Try again later.' : 'Could not send. Try again.'; if (res.ok) setTimeout(function(){ dlg.close(); }, 1200); })
      .catch(function(){ note.textContent = 'Could not send. Try again.'; });
  });
})();
</script>`;

const DIALOG = `<dialog class="gl-dialog" id="gl-report" aria-labelledby="gl-report-h">
  <form method="dialog">
    <h2 id="gl-report-h" style="margin:0;font-size:18px">Report this page</h2>
    <fieldset>
      <legend class="sr">Reason</legend>
      <label><input type="radio" name="reason" value="spam"> Spam or ads</label>
      <label><input type="radio" name="reason" value="scam"> Scam or phishing</label>
      <label><input type="radio" name="reason" value="adult"> Sexual content</label>
      <label><input type="radio" name="reason" value="hate"> Hate or harassment</label>
      <label><input type="radio" name="reason" value="copyright"> Copies someone's work</label>
      <label><input type="radio" name="reason" value="other"> Something else</label>
    </fieldset>
    <p data-note role="status" aria-live="polite" style="min-height:1.4em;margin:0 0 10px;font-size:14px"></p>
    <div class="row"><button type="button" data-cancel>Cancel</button><button type="submit">Send report</button></div>
  </form>
</dialog>`;

const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="9" cy="23" r="3.5" fill="currentColor"/><path d="M9 13a10 10 0 0 1 10 10M9 6a17 17 0 0 1 17 17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;

export function galleryPage(input: GalleryPageInput): string {
  const { origin, view, items, next, paged, now, failed } = input;
  const path = view === "new" ? "/gallery" : "/trending";
  const heading = view === "new" ? "Gallery" : "Trending";
  const title = view === "new" ? "Gallery: pages people made and shared with aired" : "Trending pages on aired";
  const description =
    view === "new"
      ? "Pages, decks and tools that their owners chose to show publicly: reports, invites, one-pagers and more, made with AI apps and published with aired."
      : "The public pages on aired that the most different people opened this week, from owners who chose to show them in the gallery.";
  const canonical = `${origin}${path}`;
  const list = items.length > 0
    ? `<ol class="gl-grid">${items.map((it) => card(it, now)).join("\n")}</ol>`
    : `<div class="gl-empty">${failed ? "The gallery couldn't load just now. Please refresh in a minute." : "Nothing here yet. Pages show up after their owners switch on <b>Show in gallery</b>, once they've had a day and some visitors."}</div>`;
  const more = next !== null ? `<p class="gl-more"><a class="start" href="/gallery?after=${encodeURIComponent(`${next.onAt.toString(36)}.${next.id}`)}" rel="next">Older pages →</a></p>` : "";
  const ld = paged || items.length === 0
    ? ""
    : `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        url: canonical,
        name: `${heading} — aired`,
        description,
        mainEntity: { "@type": "ItemList", itemListElement: items.slice(0, 24).map((it, i) => ({ "@type": "ListItem", position: i + 1, url: `${origin}/p/${it.id}`, name: it.title ?? "Untitled page" })) },
      }).replace(/</g, "\\u003c")}</script>`;
  return `<!DOCTYPE html>
<html lang="en" data-theme="daylight">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)} — aired</title>
  <meta name="description" content="${esc(description)}" />
  <link rel="canonical" href="${esc(canonical)}" />
  <meta property="og:site_name" content="aired" />
  <meta property="og:url" content="${esc(canonical)}" />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(description)}" />
  <meta property="og:type" content="website" />
  <meta property="og:image" content="${esc(origin)}/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  ${ld}
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/fonts/fonts.css" />
  <link rel="stylesheet" href="/site.css" />
  ${STYLE}
</head>
<body>
<header class="sh"><div class="sh-in">
  <a class="sh-logo" href="/" aria-label="aired home">${LOGO}aired</a>
  <nav class="sh-nav" aria-label="Main"><a href="/pricing">Pricing</a><a href="/docs">Docs</a><a href="/guides">Guides</a><a href="/templates">Templates</a></nav>
  <div class="sh-right"><a class="sh-start" href="/#publish">Publish a page</a><a class="sh-login" id="nav-auth" href="/auth/login?return=/dashboard">Log in</a><details class="sh-menu"><summary aria-label="Menu"><svg class="m-o" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16M4 16h16"/></svg><svg class="m-x" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></summary><nav aria-label="Menu"><a href="/pricing">Pricing</a><a href="/docs">Docs</a><a href="/guides">Guides</a><a href="/templates">Templates</a><a data-nav-auth href="/auth/login?return=/dashboard">Log in</a></nav></details></div>
</div></header>

<main class="wrap">
  <section class="ptop">
    <nav class="crumbs" aria-label="Breadcrumb"><a href="/">aired</a><span aria-hidden="true">/</span><span>${heading}</span></nav>
    <h1>${view === "new" ? "Made with aired" : "Trending this month"}</h1>
    <p class="lede">${view === "new" ? "Pages their owners chose to show to everyone. New pages appear once they've been switched on for a day and people have started opening them." : "Ranked by how many different people opened each page this week, newer pages first. Give a page you like a heart from the badge in its corner."}</p>
    ${paged ? "" : `<p class="gl-add">Want yours here? Open a page in your <a href="/dashboard">dashboard</a> and switch on <b>Show in gallery</b>. Pages with a PIN or a list of people never appear. Or start from a <a href="/templates">template</a>.</p>`}
    <nav class="gl-tabs" aria-label="Gallery views"><a href="/gallery"${view === "new" ? ' aria-current="page"' : ""}>Newest</a><a href="/trending"${view === "trending" ? ' aria-current="page"' : ""}>Trending</a></nav>
  </section>
  ${list}
  ${more}
</main>
${DIALOG}
<footer class="sft">
  <div class="ft-in">
    <div class="ft-brand"><a class="logo" href="/" aria-label="aired home">${LOGO}aired</a><p>Send what you made as a link.</p><a class="ft-btn" href="/#publish">Publish a page</a></div>
    <nav class="ft-nav" aria-label="Footer">
      <div><p>Product</p><a href="/pricing">Pricing</a><a href="/docs">Docs</a><a href="/guides">Guides</a><a href="/templates">Templates</a></div>
      <div><p>Gallery</p><a href="/gallery">Gallery</a><a href="/trending">Trending</a></div>
      <div><p>Compare</p><a href="/alternatives">Alternatives</a></div>
    </nav>
  </div>
  <div class="ft-bot"><span>© 2026 aired</span><a href="/abuse">Report abuse</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a></div>
</footer>
${SCRIPT}
<script src="/app.js"></script>
</body>
</html>`;
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { GATE, GRACE_MS, clock, isoDuration, loadEpisodes, pagesWithVideo, render, watchUrl } from "../scripts/video-help.ts";

const web = new URL("../../web/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, web), "utf8");
const pages = readdirSync(web).filter((f) => f.endsWith(".html") && f !== "dashboard.html");
const episodes = loadEpisodes();
const byEp = new Map(episodes.map((e) => [e.ep, e]));

test("every page's video markup matches videos.json (run node --experimental-strip-types apps/worker/scripts/video-help.ts)", () => {
  const marked = pagesWithVideo();
  assert.ok(marked.length >= 12, "the guides, /connect, /guides and the home page have videos");
  for (const f of marked) assert.equal(read(f), render(read(f), episodes), `${f} is out of date`);
});

test("videos.json: episodes 0 to 10, each with a YouTube id, a go-live time and both thumbnails", () => {
  assert.deepEqual(episodes.map((e) => e.ep), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "Eps. 11-19 stay out until their ids are known");
  assert.equal(new Set(episodes.map((e) => e.id)).size, episodes.length);
  for (const e of episodes) {
    assert.match(e.id, /^[A-Za-z0-9_-]{11}$/, `Ep. ${e.ep} id`);
    assert.match(e.live, /^2026-12-\d\dT\d\d:\d\d:00Z$/, `Ep. ${e.ep} go-live is a UTC time`);
    assert.ok(e.seconds > 30 && e.seconds < 90, `Ep. ${e.ep} length`);
    assert.ok(e.title && e.short && e.try && e.summary && e.thumbAlt, `Ep. ${e.ep} has its words`);
    for (const w of [480, 960]) assert.ok(existsSync(new URL(`img/demos/ep${e.ep}-${w}.webp`, web)), `Ep. ${e.ep} ${w}px thumbnail`);
    for (const g of e.guides) assert.ok(pages.includes(`${g}.html`), `Ep. ${e.ep} guide /${g}`);
  }
  // The launch schedule (docs/demo-videos/launch/runbook.md), 9:00 ET = 14:00 UTC.
  assert.equal(byEp.get(4)!.live, "2026-12-15T14:00:00Z");
  assert.equal(byEp.get(1)!.live, "2026-12-15T14:04:00Z");
  assert.equal(byEp.get(5)!.live, "2026-12-17T14:01:00Z");
  assert.equal(byEp.get(7)!.live, "2026-12-18T14:01:00Z");
  assert.equal(byEp.get(10)!.live, "2026-12-22T14:00:00Z");
});

test("lengths read as YouTube shows them, and as ISO 8601 for search engines", () => {
  assert.equal(clock(58.5), "0:58");
  assert.equal(clock(63.7), "1:03");
  assert.equal(isoDuration(58.5), "PT58S");
  assert.equal(isoDuration(63.7), "PT1M3S");
  assert.equal(isoDuration(60), "PT1M");
});

test("each guide shows its episode under the intro, with VideoObject data, the styles and the script", () => {
  for (const e of episodes) {
    for (const g of e.guides) {
      const html = read(`${g}.html`);
      const block = /<!-- video:block((?: \d+)+) -->/.exec(html);
      assert.ok(block && block[1].trim().split(" ").includes(String(e.ep)), `/${g} shows Ep. ${e.ep}`);
      assert.ok(html.includes(`<!-- video:ld${block[1]} -->`), `/${g} has VideoObject data for the same episodes`);
      const ld = [...html.matchAll(/<script type="application\/ld\+json" data-vh-live="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));
      const mine = ld.find((d) => d.embedUrl.endsWith(e.id));
      assert.ok(mine, `/${g} VideoObject for Ep. ${e.ep}`);
      for (const k of ["name", "description", "thumbnailUrl", "uploadDate", "duration", "embedUrl"]) assert.ok(mine[k], `${g}: ${k}`);
      assert.equal(mine["@type"], "VideoObject");
      assert.ok(html.includes('<link rel="stylesheet" href="/video-help.css" />'), `${g} loads the styles`);
      assert.ok(html.includes('<script src="/video-help.js" defer></script>'), `${g} loads the script`);
    }
  }
});

test("/guides lists every episode, each opening its guide or the pop-up", () => {
  const html = read("guides.html");
  const row = /<!-- video:row((?: \d+)+) -->/.exec(html);
  assert.ok(row, "/guides has the row");
  assert.deepEqual(row[1].trim().split(" ").map(Number), episodes.map((e) => e.ep));
  assert.ok(html.indexOf("<!-- video:row") < html.indexOf("<h2>Start here</h2>"), "above Start here");
  for (const e of episodes) {
    if (e.guides.length) assert.ok(html.includes(`<a class="vh-card" href="/${e.guides[0]}">`), `Ep. ${e.ep} opens /${e.guides[0]}`);
    else assert.ok(html.includes(`<a class="vh-card" href="${watchUrl(e)}" data-vh="${e.ep}"`), `Ep. ${e.ep} opens the pop-up`);
  }
});

test("nothing is requested from YouTube before a click", () => {
  for (const f of pages) {
    const html = read(f);
    assert.doesNotMatch(html, /<iframe[^>]*(?:youtube|ytimg)/i, `${f} embeds no YouTube player`);
    assert.doesNotMatch(html, /\b(?:src|srcset|poster|data)=["'][^"']*(?:youtube|ytimg|ggpht)/i, `${f} loads nothing from YouTube`);
    assert.doesNotMatch(html, /<link[^>]+(?:youtube|ytimg)/i, `${f} preconnects to nothing of YouTube's`);
  }
  const js = read("video-help.js");
  assert.equal((js.match(/createElement\("iframe"\)/g) ?? []).length, 1, "one place makes the player");
  assert.match(js, /function play\(btn\)/);
});

test("every pop-up link names its episode's YouTube page and go-live time", () => {
  let n = 0;
  for (const f of pages) {
    // A card carries the time on its <li>; a link on its own, on itself.
    for (const m of read(f).matchAll(/(<li data-vh-live="[^"]+">)?(<a\b[^>]*\bdata-vh="(\d+)"[^>]*>)/g)) {
      const e = byEp.get(Number(m[3]));
      assert.ok(e, `${f}: Ep. ${m[3]} is in videos.json`);
      const a = m[2]!;
      assert.ok(a.includes(`href="${watchUrl(e)}"`), `${f}: Ep. ${e.ep} link goes to its YouTube page`);
      assert.ok((m[1] ?? a).includes(`data-vh-live="${e.live}"`), `${f}: Ep. ${e.ep} link carries its go-live time`);
      assert.ok(a.includes('aria-haspopup="dialog"'), `${f}: Ep. ${e.ep} link says it opens a dialog`);
      n++;
    }
  }
  assert.ok(n >= 12, "the home page and /guides have pop-up links");
});

test("the home page: the hero link, How it works, Features and the strip, without loading YouTube", () => {
  const html = read("index.html");
  const link = (ep: number) => new RegExp(`<a\\b[^>]*data-vh="${ep}"[^>]*>([\\s\\S]*?)</a>`);
  assert.match(html.slice(html.indexOf('<div class="head">'), html.indexOf('<div class="track"')), link(1), "See it in 60 seconds opens Ep. 1");
  const how = /<section id="how-it-works"[\s\S]*?<\/section>/.exec(html)![0];
  assert.match(how, link(0));
  const features = /<section id="features"[\s\S]*?<\/section>/.exec(html)![0];
  for (const ep of [5, 6, 8, 9, 10]) assert.match(features, link(ep), `Features: Ep. ${ep}`);
  for (const ep of [9, 10]) assert.match(link(ep).exec(features)![1]!, /Pro/, `Ep. ${ep} is labelled Pro`);
  const strip = /<!-- video:strip((?: \d+)+) -->/.exec(html);
  assert.ok(strip && html.indexOf("<!-- video:strip") < html.indexOf('<section id="faq"'), "the strip sits above the FAQ");
  assert.ok(strip[1].trim().split(" ").length >= 5);
  assert.match(html, /<section id="watch"[\s\S]*?href="\/guides">See all/);
  // Nothing of it loads with the first screen (Lighthouse counts every request before the hero's LCP):
  // the styles and the script come on the first scroll, tap or key, and an early pop-up click waits for them.
  assert.doesNotMatch(html, /<link rel="stylesheet" href="\/video-help\.css" \/>\n/, "no blocking stylesheet");
  assert.doesNotMatch(html, /<script src="\/video-help\.js"/, "no script tag for it");
  assert.match(html, /l\.href="\/video-help\.css"[\s\S]*s\.src="\/video-help\.js"[\s\S]*window\.vhPending=a/);
  assert.match(read("video-help.js"), /window\.vhReady = true;\n  if \(window\.vhPending\)/);
});

test("every inline gate is the same one, and it removes an episode until its time plus the grace", () => {
  for (const f of pages) {
    for (const m of read(f).matchAll(/<script>document\.querySelectorAll\("\[data-vh-live\]"\)[\s\S]*?<\/script>/g)) {
      assert.equal(m[0], GATE, `${f}: copy GATE from scripts/video-help.ts`);
    }
  }
  const body = GATE.replace(/^<script>/, "").replace(/<\/script>$/, "");
  assert.doesNotMatch(body, /</, "no < inside, so simple HTML parsers don't read a tag");
  const live = "2026-12-17T14:01:00Z";
  const run = (now: number) => {
    let removed = false;
    const el = { getAttribute: () => live, remove: () => { removed = true; } };
    const fakeDate = { now: () => now, parse: Date.parse };
    new Function("document", "Date", body)({ querySelectorAll: () => [el] }, fakeDate);
    return removed;
  };
  const t = Date.parse(live);
  assert.equal(run(t - 86_400_000), true, "a day early: removed");
  assert.equal(run(t + GRACE_MS - 1), true, "inside the grace: removed");
  assert.equal(run(t + GRACE_MS), false, "after the grace: shown");
});

test("the Markdown copy of a guide carries its video line", () => {
  assert.match(read("share-claude-artifacts.md"), /\n\*\*Video \(0:44\):\*\* \[Share a Claude artifact with anyone, no login\]\(https:\/\/www\.youtube\.com\/watch\?v=V7EXvt1zx48\)\. Try it in Claude: "Give me this quiz as a single HTML file, then share it with aired\."\n/);
  assert.match(read("proposals.md"), /\*\*Video \(1:06, Pro\):\*\*[\s\S]*\*\*Video \(1:03, Pro\):\*\*/);
});

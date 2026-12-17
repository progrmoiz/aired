import { setupApi } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fakeD1 } from "./helpers/d1.ts";

const { SITE_PAGES, sourceName, visitPage } = await import("../src/lib/site-visit.ts");
const { MAX_ROWS_A_DAY, countSite } = await import("../src/lib/site-counts.ts");

const web = new URL("../../web/", import.meta.url);
const NOW = Date.parse("2026-12-17T12:00:00Z");
type Raw = ReturnType<typeof fakeD1>["raw"];
const rows = (raw: Raw) => raw.prepare("SELECT day, step, page, source, n FROM site_counts ORDER BY step, page, source").all().map((r) => ({ ...(r as object) }));
const settle = () => new Promise((r) => setTimeout(r, 20));

test("every page of the site that loads app.js has a name, and nothing else does", () => {
  const files = readdirSync(web)
    .filter((f) => f.endsWith(".html") && !["index.html", "404.html"].includes(f))
    .filter((f) => readFileSync(new URL(f, web), "utf8").includes('src="/app.js"'))
    .map((f) => f.replace(/\.html$/, ""));
  // /gallery and /trending are drawn by the Worker (routes/gallery.ts).
  assert.deepEqual([...SITE_PAGES].sort(), [...files, "home", "gallery", "trending"].sort());
});

test("a path becomes one of the site's page names, or other", () => {
  assert.equal(visitPage("/"), "home");
  assert.equal(visitPage("/html-to-link"), "html-to-link");
  assert.equal(visitPage("/pricing/"), "pricing");
  assert.equal(visitPage("/docs.html"), "docs");
  for (const p of ["/nope", "/p/abc123", "/home", "", undefined, 3, "/constructor"]) assert.equal(visitPage(p), "other", String(p));
});

test("where a visit came from: a name for the big ones, a bare host for the rest", () => {
  const s = (o: { from?: unknown; utm?: unknown }) => sourceName(o, "aired.sh");
  assert.equal(s({ from: "www.google.com" }), "google");
  assert.equal(s({ from: "google.co.uk" }), "google");
  assert.equal(s({ from: "com.google.android.googlequicksearchbox" }), "google");
  assert.equal(s({ from: "chatgpt.com" }), "chatgpt");
  assert.equal(s({ from: "claude.ai" }), "claude");
  assert.equal(s({ from: "gemini.google.com" }), "gemini");
  assert.equal(s({ from: "t.co" }), "x");
  assert.equal(s({ from: "old.reddit.com" }), "reddit");
  assert.equal(s({ from: "News.YCombinator.com" }), "hackernews");
  assert.equal(s({ from: "blog.example.org" }), "blog.example.org");
  assert.equal(s({ from: "inside" }), "inside");
  assert.equal(s({}), "direct");
  // ChatGPT adds utm_source=chatgpt.com to links; its app often sends no referrer.
  assert.equal(s({ from: "", utm: "chatgpt.com" }), "chatgpt");
  // Free text in utm_source is somebody's label, maybe a person's: not kept.
  assert.equal(s({ from: "", utm: "jane-doe" }), "direct");
  assert.equal(s({ from: "", utm: "jane@example.com" }), "direct");
  assert.equal(s({ from: "", utm: "jane.doe" }), "direct", "a host in utm_source counts only when it's one we name");
  // Lookalikes and junk.
  assert.equal(s({ from: "notgoogle.com" }), "notgoogle.com");
  assert.equal(s({ from: "google.evil.example" }), "google.evil.example");
  for (const bad of ["a b.com", "https://x.com/jane", "<b>.com", "10.0.0.1", "localhost", `${"a".repeat(101)}.com`, 5, null]) assert.equal(s({ from: bad }), "direct", String(bad));
});

test("counts add up per day, step, page and source", async () => {
  const { db, raw } = fakeD1();
  const one = { step: "visit", page: "home", source: "google" } as const;
  await countSite(db, one, NOW);
  await countSite(db, one, NOW);
  await countSite(db, { ...one, step: "publish" }, NOW);
  await countSite(db, one, NOW + 86_400_000);
  assert.deepEqual(rows(raw), [
    { day: "2026-12-17", step: "publish", page: "home", source: "google", n: 1 },
    { day: "2026-12-17", step: "visit", page: "home", source: "google", n: 2 },
    { day: "2026-12-18", step: "visit", page: "home", source: "google", n: 1 },
  ]);
});

test("made-up hosts can't fill the table: past the daily cap they're counted as other", async () => {
  const { db, raw } = fakeD1();
  raw.exec(`WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < ${MAX_ROWS_A_DAY}) INSERT INTO site_counts SELECT '2026-12-17', 'visit', 'home', 's' || x || '.com', 1 FROM i`);
  await countSite(db, { step: "visit", page: "home", source: "new.example" }, NOW);
  await countSite(db, { step: "visit", page: "home", source: "newer.example" }, NOW);
  await countSite(db, { step: "visit", page: "home", source: "s5.com" }, NOW);
  const n = (source: string) => (raw.prepare("SELECT n FROM site_counts WHERE source = ?").get(source) as { n: number } | undefined)?.n;
  assert.equal(n("other"), 2);
  assert.equal(n("new.example"), undefined);
  assert.equal(n("s5.com"), 2, "a source already there keeps counting");
  await countSite(db, { step: "visit", page: "docs", source: "google" }, NOW);
  await countSite(db, { step: "visit", page: "docs", source: "tag:badge" }, NOW);
  assert.equal(n("google"), 1, "junk can't push our own names out");
  assert.equal(n("tag:badge"), 1);
});

test("POST /api/site-visit counts a visit, and only tags we made are kept", async () => {
  const s = setupApi();
  const visit = (body: unknown) => s.post("/api/site-visit", body, { "X-Aired-Request": "1", Origin: "https://aired.sh" });
  assert.equal((await visit({ page: "/", from: "www.google.com" })).status, 204);
  assert.equal((await visit({ page: "/pricing", from: "t.co", ref: "badge" })).status, 204);
  assert.equal((await visit({ page: "/pricing", from: "t.co", ref: "email-jane-doe" })).status, 204);
  assert.equal((await visit("{")).status, 400);
  assert.equal((await visit([])).status, 400);
  assert.deepEqual(rows(s.raw).map(({ page, source, n }: any) => [page, source, n]), [["home", "google", 1], ["pricing", "tag:badge", 1], ["pricing", "x", 1]]);
});

test("a visit another website posts isn't counted", async () => {
  const s = setupApi();
  const res = await s.post("/api/site-visit", { page: "/" }, { "X-Aired-Request": "1", Origin: "https://evil.example" });
  assert.equal(res.status, 204);
  assert.deepEqual(rows(s.raw), []);
});

test("a publish from the site's form counts with where that visit came from; other publishes don't", async () => {
  const s = setupApi();
  const html = "<!doctype html><title>Hi</title><p>Hello there, this is a page.</p>";
  const site = { Origin: "https://aired.sh", "X-Aired-Request": "1" };
  assert.equal((await s.post("/api/publish", { html }, { ...site, "X-Aired-Source": "home", "X-Aired-From": "from=chatgpt.com" })).status, 200);
  assert.equal((await s.post("/api/publish", { html }, { ...site, "X-Aired-Source": "guide:html-to-link", "X-Aired-From": "from=inside" })).status, 200);
  assert.equal((await s.post("/api/publish", { html }, { ...site, "X-Aired-Source": "viewer" })).status, 200);
  assert.equal((await s.post("/api/publish", { html }, { "X-Aired-Source": "home", "X-Aired-From": "from=google.com" })).status, 200);
  // /aired-vs-docsend has the home form, which says "home".
  assert.equal((await s.post("/api/publish", { html }, { ...site, "X-Aired-Source": "home", "X-Aired-From": "from=&page=%2Faired-vs-docsend" })).status, 200);
  await settle();
  assert.deepEqual(rows(s.raw).map(({ step, page, source, n }: any) => [step, page, source, n]), [
    ["publish", "aired-vs-docsend", "direct", 1],
    ["publish", "home", "chatgpt", 1],
    ["publish", "html-to-link", "inside", 1],
    ["publish", "html-viewer", "unknown", 1],
  ]);
});

/** Runs app.js's own initSiteVisit with a stand-in browser, and returns what it would send. */
function arrive(o: { url?: string; referrer?: string; nav?: string; webdriver?: boolean; hidden?: boolean }) {
  const js = readFileSync(new URL("app.js", web), "utf8");
  const pick = (name: string) => js.slice(js.indexOf(`  function ${name}()`), js.indexOf("\n  }\n", js.indexOf(`  function ${name}()`)) + 5);
  const sent: Array<Record<string, string>> = [];
  const listeners: Array<() => void> = [];
  const win: { airedCameFrom?: string } = {};
  const doc = {
    referrer: o.referrer ?? "",
    visibilityState: o.hidden ? "hidden" : "visible",
    addEventListener: (_: string, f: () => void) => listeners.push(f),
    removeEventListener: () => listeners.splice(0),
  };
  const run = new Function("window", "document", "location", "navigator", "performance", "fetch", `${pick("currentRef")}${pick("initSiteVisit")}initSiteVisit();`);
  run(win, doc, new URL(o.url ?? "https://aired.sh/"), { webdriver: o.webdriver ?? false }, { getEntriesByType: () => [{ type: o.nav ?? "navigate" }] }, (_: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return Promise.resolve();
  });
  return { sent, from: win.airedCameFrom, show: () => { doc.visibilityState = "visible"; [...listeners].forEach((f) => f()); } };
}

test("the browser sends one visit per arrival from outside, with the referrer's host only", () => {
  assert.deepEqual(arrive({ referrer: "https://www.google.com/search?q=secret" }).sent, [{ from: "www.google.com", page: "/" }]);
  assert.deepEqual(arrive({ url: "https://aired.sh/docs?utm_source=chatgpt.com&ref=x-launch" }).sent, [{ from: "", utm: "chatgpt.com", ref: "x-launch", page: "/docs" }]);
  assert.deepEqual(arrive({ url: "https://aired.sh/claim", referrer: "https://github.com/login" }).sent, [], "back from signing in");
  const inside = arrive({ referrer: "https://aired.sh/docs" });
  assert.deepEqual([inside.sent, inside.from], [[], "from=inside&page=%2F"]);
  assert.deepEqual(arrive({ nav: "reload" }).sent, []);
  assert.deepEqual(arrive({ nav: "back_forward" }).sent, []);
  assert.deepEqual(arrive({ webdriver: true }).sent, []);
});

test("a background tab counts once, when it's first seen", () => {
  const tab = arrive({ hidden: true });
  assert.equal(tab.sent.length, 0);
  tab.show();
  tab.show();
  assert.equal(tab.sent.length, 1);
});

test("a publish still works when none of this can be saved", async () => {
  const s = setupApi();
  s.raw.exec("DROP TABLE site_counts; ALTER TABLE pages DROP COLUMN agent");
  const res = await s.post("/api/publish", { html: "<title>Hi</title><p>Hello there, a page.</p>" }, { Origin: "https://aired.sh", "X-Aired-Request": "1", "X-Aired-Source": "home", "X-Aired-From": "from=" });
  assert.equal(res.status, 200);
  const tool = await s.post("/api/publish", { html: "<title>Hi</title><p>Hello there, a page.</p>" }, { "X-Aired-Agent": "chatgpt" });
  const { id } = (await tool.json()) as { id: string };
  await settle();
  assert.equal((s.raw.prepare("SELECT source FROM pages WHERE id = ?").get(id) as { source: string }).source, "http");
  assert.equal((await s.post("/api/site-visit", { page: "/" }, { "X-Aired-Request": "1", Origin: "https://aired.sh" })).status, 204);
});

test("counting can't stop the publish form: it's guarded, and runs before it", () => {
  const js = readFileSync(new URL("app.js", web), "utf8");
  assert.match(js, /try \{ initSiteVisit\(\); \} catch \(e\) \{[^}]*\}\n\s*if \(form\) initForm\(\);/);
  assert.doesNotMatch(js, /Object\.fromEntries/);
});

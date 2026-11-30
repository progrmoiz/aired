import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The starter templates (@aired/core templates.ts) and their copies on the
// website (scripts/sync-templates.mjs): aired.sh/templates, the files its
// previews and the dashboard's "Start from a template" load, and how each
// template is built.
const { TEMPLATES, getTemplate } = await import("@aired/core");
const { expected } = await import("../../../scripts/sync-templates.mjs");
const { isAllowedReturn } = await import("../src/lib/return-path.ts");
const repo = (f: string) => readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8");

test("the website's template files match @aired/core (run node scripts/sync-templates.mjs)", () => {
  const want = expected() as Record<string, string>;
  for (const [path, text] of Object.entries(want)) assert.equal(repo(path), text, `${path} is out of date: run pnpm --filter @aired/core build && node scripts/sync-templates.mjs`);
  const index = JSON.parse(want["apps/web/template-files/index.json"]!) as { templates: Array<{ name: string; preview: string | null }> };
  assert.equal(index.templates.length, TEMPLATES.length);
  const page = repo("apps/web/templates.html");
  for (const t of TEMPLATES.filter((x) => x.format === "html")) {
    assert.ok(page.includes(`href="/dashboard?template=${t.name}"`), t.name);
    assert.ok(page.includes(`npx aired new ${t.name}`), t.name);
  }
  assert.match(page, /<link rel="canonical" href="https:\/\/aired\.sh\/templates" \/>/);
  assert.ok(repo("apps/web/sitemap.xml").includes("<loc>https://aired.sh/templates</loc>"));
});

const STARTERS = ["proposal", "monthly-report", "pitch-deck", "invoice", "one-pager", "launch-page", "event-invite", "case-study", "team-update", "link-in-bio"];

test("the ten starters: self-contained, responsive, accessible, and restyled by the design system", () => {
  for (const name of STARTERS) {
    const t = getTemplate(name);
    assert.ok(t, name);
    const html = t.content;
    assert.equal(t.format, "html", name);
    assert.match(html, /<html lang="en">/, name);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, name);
    assert.match(html, /<title>[^<]+<\/title>/, name);
    assert.ok(html.includes("var(--brand-primary, "), `${name} follows --brand-primary`);
    assert.ok(html.includes("var(--brand-font-body, "), `${name} follows the design system's font`);
    assert.ok(html.includes(":focus-visible"), `${name} shows keyboard focus`);
    // Nothing loaded from elsewhere: no scripts, styles, fonts or images by URL.
    assert.doesNotMatch(html, /<(?:script|link|img|iframe)[^>]+(?:src|href)="https?:/i, `${name} loads nothing from elsewhere`);
    assert.doesNotMatch(html, /@import|url\(\s*["']?https?:/i, name);
    assert.ok(html.length < 16 * 1024, `${name} is ${html.length} bytes`);
    if (t.deck) {
      assert.match(html, /<meta name="aired" content="deck">/);
      assert.ok((html.match(/<section\b/g) ?? []).length >= 10, "a full deck");
      assert.ok((html.match(/<aside class="notes">/g) ?? []).length >= 3, "speaker notes on several slides");
    } else {
      assert.equal((html.match(/<h1\b/g) ?? []).length, 1, `${name} has one h1`);
      assert.match(html, /prefers-color-scheme: dark/, `${name} has a dark mode`);
    }
    // Every form field has a label.
    for (const m of html.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"/g)) {
      if (/type="(?:hidden|submit|button)"/.test(m[0])) continue;
      assert.ok(html.includes(`for="${m[1]}"`) || /aria-label=/.test(m[0]), `${name}: #${m[1]} has a label`);
    }
  }
  const rsvp = getTemplate("event-invite")!.content;
  assert.match(rsvp, /aired\.collect\.save\(/);
  assert.match(rsvp, /aired\.collect\.mine\(\)/);
  assert.match(rsvp, /data-aired-notice/);
  assert.match(getTemplate("invoice")!.content, /@media print/);
});

test("aired.sh/templates' Use this template comes back to the same template after signing in, and nothing else rides along", () => {
  assert.ok(isAllowedReturn("/dashboard?template=pitch-deck"));
  for (const bad of ["/dashboard?template=", "/dashboard?template=a&x=1", "/dashboard?template=../x", "/dashboard?template=" + "a".repeat(41), "/dashboard?template=Proposal", "//evil.example/dashboard?template=a"]) {
    assert.ok(!isAllowedReturn(bad), bad);
  }
});

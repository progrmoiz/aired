import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { SITE_FOOTER } from "../src/lib/site-footer.ts";

const web = new URL("../../web/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, web), "utf8");
// The homepage footer sits inside its closing scene: an extra class, and the
// button opens the form on the same page.
const same = (html: string) => html.replace('class="sft in-sky"', 'class="sft"').replace('href="#publish"', 'href="/#publish"');

test("every page and the gallery have the same footer", () => {
  const pages = readdirSync(web).filter((f) => f.endsWith(".html") && f !== "dashboard.html");
  assert.ok(pages.length > 30);
  for (const f of pages) {
    const footer = /<footer class="sft[\s\S]*?<\/footer>/.exec(read(f));
    assert.ok(footer, `${f} has no footer`);
    assert.equal(same(footer[0]), SITE_FOOTER, `${f}: copy its footer into src/lib/site-footer.ts, or the other way`);
  }
});

test("the gallery renders that footer", () => {
  assert.match(readFileSync(new URL("../src/lib/gallery-page.ts", import.meta.url), "utf8"), /\$\{SITE_FOOTER\}/);
});

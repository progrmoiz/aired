import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeD1 } from "./helpers/d1.ts";
import { badgeRef, refTag } from "../src/lib/ref-tag.ts";
import { MAX_NEW_ROWS_PER_DAY, countRefVisit } from "../src/lib/ref-store.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");

test("only our channel names make a tag", () => {
  for (const ok of ["x", "x-launch", "badge", "badge-Zlm4dmW4ED", "reddit-ClaudeAI", "embed"]) assert.equal(refTag(ok), ok);
  for (const no of ["", "kim", "xlaunch", "x-", "x-a@b.com", "x-<b>", "x launch", `x-${"a".repeat(41)}`, "X-launch", null, undefined, 1]) assert.equal(refTag(no), null);
});

test("the badge names the post, else the page, and never a page that isn't public", () => {
  assert.equal(badgeRef({ pageId: "Zlm4dmW4ED", isPublic: true, visit: null }), "badge-Zlm4dmW4ED");
  assert.equal(badgeRef({ pageId: "Zlm4dmW4ED", isPublic: false, visit: null }), "badge");
  assert.equal(badgeRef({ pageId: "Zlm4dmW4ED", isPublic: true, visit: "x-launch" }), "x-launch");
});

test("visits add up per day, tag and page, and junk tags are capped per day", async () => {
  const { db, raw } = fakeD1();
  await countRefVisit(db, "x-launch", "page1", NOW);
  await countRefVisit(db, "x-launch", "page1", NOW);
  await countRefVisit(db, "x-launch", "page2", NOW);
  const rows = raw.prepare("SELECT day, tag, page_id, visits FROM ref_visits ORDER BY page_id").all().map((r) => ({ ...(r as object) }));
  assert.deepEqual(rows, [
    { day: "2026-12-03", tag: "x-launch", page_id: "page1", visits: 2 },
    { day: "2026-12-03", tag: "x-launch", page_id: "page2", visits: 1 },
  ]);
  for (let i = 0; i < MAX_NEW_ROWS_PER_DAY + 20; i++) await countRefVisit(db, `x-junk${i}`, "page1", NOW);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM ref_visits").get()!.n, MAX_NEW_ROWS_PER_DAY);
  await countRefVisit(db, "x-launch", "page1", NOW);
  assert.equal(raw.prepare("SELECT visits FROM ref_visits WHERE tag = 'x-launch' AND page_id = 'page1'").get()!.visits, 3, "a known tag still counts");
});

test("the website's copy of the rule matches the Worker's", () => {
  const web = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../src/lib/ref-tag.ts", import.meta.url), "utf8");
  const rule = /const TAG = (\/\^.*\$\/);/.exec(worker)![1]!;
  assert.ok(web.includes(rule));
});

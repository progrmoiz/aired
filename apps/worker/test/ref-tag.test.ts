import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeD1 } from "./helpers/d1.ts";
import { refTag } from "../src/lib/ref-tag.ts";
import { countRefVisit, registeredTag } from "../src/lib/ref-store.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");

test("only our channel names make a tag", () => {
  for (const ok of ["x", "x-launch", "badge", "reddit-ClaudeAI", "embed"]) assert.equal(refTag(ok), ok);
  for (const no of ["", "kim", "xlaunch", "x-", "x-a@b.com", "x-<b>", "x launch", `x-${"a".repeat(41)}`, "X-launch", null, undefined, 1]) assert.equal(refTag(no), null);
});

test("only tags we made count, per day, and nobody else's is kept", async () => {
  const { db, raw } = fakeD1();
  assert.equal(await registeredTag(db, "badge"), "badge", "made by the migration");
  assert.equal(await registeredTag(db, "x-launch"), null, "right shape, but not made");
  assert.equal(await registeredTag(db, "email-jane-doe"), null);
  raw.exec("INSERT INTO ref_tags (tag, created_at) VALUES ('x-launch', '2026-12-03')");
  assert.equal(await registeredTag(db, "x-launch"), "x-launch");
  await countRefVisit(db, "x-launch", NOW);
  await countRefVisit(db, "x-launch", NOW);
  await countRefVisit(db, "x-launch", NOW + 86_400_000);
  assert.deepEqual(raw.prepare("SELECT day, tag, visits FROM ref_visits ORDER BY day").all().map((r) => ({ ...(r as object) })), [
    { day: "2026-12-03", tag: "x-launch", visits: 2 },
    { day: "2026-12-04", tag: "x-launch", visits: 1 },
  ]);
  raw.exec("DROP TABLE ref_tags");
  assert.equal(await registeredTag(db, "x-launch"), null, "a D1 error means no tag");
});

test("the website's copy of the rule matches the Worker's", () => {
  const web = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../src/lib/ref-tag.ts", import.meta.url), "utf8");
  const rule = /const TAG = (\/\^.*\$\/);/.exec(worker)![1]!;
  assert.ok(web.includes(rule));
});

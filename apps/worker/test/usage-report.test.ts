import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./helpers/d1.ts";
import { usageQueries } from "../src/lib/usage-report.ts";

const NOW = Date.parse("2026-12-17T12:00:00Z");

test("the report adds up visits, publishes, tools, sign-ups and returns, without the team's own", () => {
  const { raw } = fakeD1();
  const U = 1_000_000_000_000;
  raw.exec(`
    INSERT INTO site_counts VALUES ('2026-12-17','visit','home','google',10), ('2026-12-17','publish','home','google',2), ('2026-12-16','visit','docs','chatgpt',3), ('2026-12-01','visit','home','google',99);
    INSERT INTO users (id, login, created_at, signup_via) VALUES (${U + 1},'a','2026-12-16T10:00:00Z','keep_page'), (${U + 2},'b','2026-12-16T10:00:00Z',NULL), (${U + 9},'team','2026-12-16T10:00:00Z','site');`);
  const page = raw.prepare("INSERT INTO pages (id, owner_id, size, token_hash, created_at, updated_at, source, agent) VALUES (?, ?, 1, 'x', ?, 0, ?, ?)");
  page.run("p1", U + 1, NOW - 86_400_000, "http", "chatgpt");
  page.run("p2", U + 1, NOW, "home", null);
  page.run("p3", null, NOW, "http", null);
  page.run("p4", U + 9, NOW, "cli", "claude-code");
  page.run("old", null, NOW - 40 * 86_400_000, "http", "curl");
  const q = Object.values(usageQueries({ days: 7, skip: [U + 9], nowMs: NOW })).map((sql) => raw.prepare(sql).all().map((r) => Object.values(r as object)));
  assert.deepEqual(q[0], [["google", 10, 2], ["chatgpt", 3, 0]]);
  assert.deepEqual(q[1], [["home", 10, 2], ["docs", 3, 0]]);
  assert.deepEqual(q[2], [["http", 2, 1], ["home", 1, 1]]);
  assert.deepEqual(q[3]!.sort(), [["(didn't say)", 1, 0], ["chatgpt", 1, 1]]);
  assert.deepEqual(q[4]!.sort(), [["(not recorded)", "", 1, 0], ["keep_page", "", 1, 1]]);
  assert.deepEqual(q[5]!.sort(), [["(no page yet)", 1], ["http", 1]]);
  assert.deepEqual(q[6], [[1, 1]]);
});

test("only whole days and account ids go into the SQL", () => {
  assert.throws(() => usageQueries({ days: NaN, skip: [], nowMs: NOW }));
  assert.throws(() => usageQueries({ days: 7, skip: [NaN], nowMs: NOW }));
});

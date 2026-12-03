#!/usr/bin/env node
// Which posts bring visitors and signups (D1 ref_visits and
// users.signup_source, migrations/0048), through wrangler.
//
//   node scripts/sources.mjs               production, last 30 days (needs `wrangler login`)
//   node scripts/sources.mjs --days 7
//   node scripts/sources.mjs --add x-launch   make a tag (a link's tag counts only once it's made)
//   node scripts/sources.mjs --local          the local wrangler dev database
//
// Tag a link by adding ?ref=<channel>-<label>, e.g. aired.sh/p/abc?ref=x-launch
// (the channel names are in src/lib/ref-tag.ts).

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { refTag } from "../src/lib/ref-tag.ts";

const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const at = args.indexOf("--days");
const days = Number(at >= 0 ? args[at + 1] : "30");
if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("--days must be 1 to 3650");

const d1 = (command) =>
  JSON.parse(
    execFileSync(
      "npx",
      ["wrangler", "d1", "execute", "aired", args.includes("--local") ? "--local" : "--remote", "--json", "--command", command],
      { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  )[0]?.results ?? [];

const adding = args.indexOf("--add");
if (adding >= 0) {
  const tag = refTag(args[adding + 1]);
  if (tag === null) throw new Error("--add needs a tag like x-launch (channel names: src/lib/ref-tag.ts)");
  // refTag allows only letters, digits, - and _, so the tag is safe to quote.
  d1(`INSERT OR IGNORE INTO ref_tags (tag, created_at) VALUES ('${tag}', '${new Date().toISOString().slice(0, 10)}')`);
  console.log(`Made ${tag}. Use it as ?ref=${tag}`);
  process.exit(0);
}

const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const sql =
  "SELECT tag, SUM(visits) AS visits, SUM(signups) AS signups FROM (" +
  `SELECT tag, visits, 0 AS signups FROM ref_visits WHERE day >= '${since}' UNION ALL ` +
  `SELECT COALESCE(signup_source, '(no tag)') AS tag, 0, 1 FROM users WHERE id >= 1000000000000 AND created_at >= '${since}'` +
  ") GROUP BY tag ORDER BY signups DESC, visits DESC";
// Ids below 10^12 are GitHub-era accounts, whose row can be made long after they signed up.
const rows = d1(sql);
console.log(`Last ${days} days`);
if (rows.length === 0) console.log("Nothing yet.");
else console.table(rows);

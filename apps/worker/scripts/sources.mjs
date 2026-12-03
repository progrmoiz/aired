#!/usr/bin/env node
// Which posts and pages bring visitors and signups (D1 ref_visits and
// users.signup_source, migrations/0048): a read-only SELECT through wrangler.
//
//   node scripts/sources.mjs               production, last 30 days (needs `wrangler login`)
//   node scripts/sources.mjs --days 7
//   node scripts/sources.mjs --local
//
// Tag a link by adding ?ref=<channel>-<label>, e.g. aired.sh/p/abc?ref=x-launch
// (the channel names are in src/lib/ref-tag.ts).

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const at = args.indexOf("--days");
const days = Number(at >= 0 ? args[at + 1] : "30");
if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("--days must be 1 to 3650");

const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const sql =
  "SELECT tag, SUM(visits) AS visits, SUM(signups) AS signups FROM (" +
  `SELECT tag, visits, 0 AS signups FROM ref_visits WHERE day >= '${since}' UNION ALL ` +
  `SELECT COALESCE(signup_source, '(no tag)') AS tag, 0, 1 FROM users WHERE created_at >= '${since}'` +
  ") GROUP BY tag ORDER BY signups DESC, visits DESC";
const out = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", "aired", args.includes("--local") ? "--local" : "--remote", "--json", "--command", sql],
  { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const rows = JSON.parse(out)[0]?.results ?? [];
console.log(`Last ${days} days`);
if (rows.length === 0) console.log("Nothing yet.");
else console.table(rows);

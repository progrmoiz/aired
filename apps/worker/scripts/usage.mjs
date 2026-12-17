#!/usr/bin/env node
// How people use aired: visits to the site and where they came from, how many
// published, which tools publish, how accounts are made, who came back
// (src/lib/usage-report.ts), through wrangler. Reads only.
//
//   node --experimental-strip-types scripts/usage.mjs           production, last 30 days (needs `wrangler login`)
//   node --experimental-strip-types scripts/usage.mjs --days 7
//   node --experimental-strip-types scripts/usage.mjs --skip 12,34   leave out these account ids (your own), or AIRED_TEAM_IDS
//   node --experimental-strip-types scripts/usage.mjs --json
//   node --experimental-strip-types scripts/usage.mjs --local   the local wrangler dev database
//
// Pages include adverts and tests: this counts pages, it doesn't judge them.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { usageQueries } from "../src/lib/usage-report.ts";

const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const days = Number(value("--days") ?? "30");
const skip = (value("--skip") ?? process.env.AIRED_TEAM_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(Number);

const queries = usageQueries({ days, skip, nowMs: Date.now() });
const answers = JSON.parse(
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "aired", args.includes("--local") ? "--local" : "--remote", "--json", "--command", Object.values(queries).join(";\n")],
    { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ),
);
const report = Object.fromEntries(Object.keys(queries).map((name, i) => [name, answers[i]?.results ?? []]));

if (args.includes("--json")) {
  console.log(JSON.stringify({ days, ...report }, null, 2));
} else {
  console.log(`Last ${days} days`);
  for (const [name, rows] of Object.entries(report)) {
    console.log(`\n${name}`);
    if (rows.length === 0) console.log("Nothing yet.");
    else console.table(rows);
  }
}

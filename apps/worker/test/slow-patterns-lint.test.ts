import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { lintRegex, regexLiterals } from "./helpers/regex-lint.ts";

/**
 * A lint-style check: no regex in the worker's source (or the core package)
 * may have a shape that backtracks or rescans (nested
 * unbounded repeats, a repeated alternation whose branches overlap, two
 * overlapping unbounded runs in a row, an unanchored literal followed by a
 * run that crosses later copies of it, or a lookahead that scans to the end).
 * helpers/regex-lint.ts says how each is found and what it can't see.
 *
 * A flagged regex that is safe anyway goes in ALLOWED with the reason. The
 * timing guard (slow-patterns.test.ts) runs the code itself; this catches the
 * shape in review, before anyone writes a crafted input for it.
 */

/** Every TypeScript file of the worker and the core package. */
function tsFiles(dir: URL, prefix: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(new URL(`${e.name}/`, dir), `${prefix}${e.name}/`) : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") ? [`${prefix}${e.name}`] : [],
  );
}
export const MODULES = [...tsFiles(new URL("../src/", import.meta.url), "src/"), ...tsFiles(new URL("../../../packages/core/src/", import.meta.url), "../../packages/core/src/")];

/** file → regex source → why it's linear anyway. */
const ALLOWED: Record<string, Record<string, string>> = {
  "src/lib/spam.ts": {
    [String.raw`href\s*=\s*["']\s*((?:https?:)?\/\/[^"'\s]+)`]: "the [^\"'\\s]+ run is last and needs one character, so once reached it always matches; nothing after it can fail and send it back",
  },
  "src/lib/app-install.ts": {
    [String.raw`(?:^|;|\s)background(?:-color)?\s*:\s*([^;}!]+)`]: "\\s* then [^;}!]+ at the end: the run needs one character and nothing follows it, so a match never backtracks across the spaces",
  },
  "src/lib/email-sender.ts": {
    [String.raw`^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$`]: "reads EMAIL_FROM, the operator's own setting (or the built-in default), never anything a visitor sends",
  },
  "src/lib/mcp-extras.ts": {
    [String.raw`^#\s+(.+)$`]: "reads the first heading of aired's own bundled skill files, not user content",
  },
  "src/lib/version-diff.ts": {
    [String.raw`data:[a-z0-9.+/-]{1,100}(?:;[a-z0-9=.+-]{1,100}){0,8},[^"'\s)<>]{120,}`]: "after the bounded media type the run only has to reach 120 characters, then it matches; a failing start costs at most ~1,000 characters",
  },
};

test("no regex in the worker or core has a backtracking or rescanning shape", () => {
  const problems: string[] = [];
  let seen = 0;
  for (const file of MODULES) {
    const code = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const re of regexLiterals(code)) {
      seen++;
      const findings = lintRegex(re.source, re.flags);
      if (findings.length === 0 || ALLOWED[file]?.[re.source] !== undefined) continue;
      problems.push(`${file}:${re.line} /${re.source}/${re.flags}\n    ${findings.map((f) => `${f.rule}: ${f.detail}`).join("\n    ")}`);
    }
  }
  assert.ok(seen > 600, `read ${seen} regexes: the extractor is finding them`);
  assert.equal(problems.length, 0, `Regexes that can take quadratic time on crafted input. Rewrite as an indexOf scan (lib/html-tags.ts has helpers), or, if it is linear anyway, add it to ALLOWED with the reason:\n  ${problems.join("\n  ")}`);
});

test("the lint flags the shapes of this week's slow-pattern bugs, and leaves the fixed versions alone", () => {
  const flagged = (source: string, flags = "") => lintRegex(source, flags).map((f) => f.rule);
  // The regexes the linear-time fixes replaced (titles, meta tags, the early script, decks, exports, the favicon sanitizer, app look, front matter, mcp-card).
  assert.deepEqual(flagged(String.raw`<title[^>]*>([^<]*)<\/title>`, "i"), ["rescan"]);
  assert.deepEqual(flagged(String.raw`<meta\b[^>]*>`, "gi"), ["rescan"]);
  assert.deepEqual(flagged(String.raw`<head(?:\s[^>]*)?>`, "i"), ["rescan"]);
  assert.deepEqual(flagged(String.raw`<script[\s\S]*?<\/script\s*>`, "gi"), ["rescan"]);
  assert.deepEqual(flagged(String.raw`<\/body>(?![\s\S]*<\/body>)`, "i"), ["lookahead"]);
  assert.deepEqual(flagged(String.raw`\s+(?![^(]*\))`), ["lookahead"]);
  assert.ok(flagged(String.raw`^#[ \t]+(.+?)[ \t#]*$`, "m").includes("adjacent"));
  assert.ok(flagged(String.raw`^([A-Za-z_][\w-]*)\s*:\s*(.*)$`).includes("adjacent"));
  // Found in the second review: the favicon href regex (a lookahead between \s* and [^"']*) and the tablet check.
  assert.ok(flagged(String.raw`(href|xlink:href)\s*=\s*("|')\s*(?!#|data:image\/)[^"']*\2`, "gi").includes("adjacent"));
  assert.ok(flagged(String.raw`iPad|Tablet|PlayBook|Silk|Kindle|(Android(?!.*Mobile))`, "i").includes("lookahead"));
  // Textbook shapes.
  assert.deepEqual(flagged("(a+)+$"), ["nested"]);
  assert.deepEqual(flagged("(a[a-z]+)*$"), ["nested"], "a separator the run can match isn't one");
  assert.ok(flagged(String.raw`(?:"[^"]*"|[^>])*>`).includes("alternation"));
  assert.ok(flagged("(a|ab)*c").includes("alternation"));
  // Fine: anchored, bounded, one run with nothing to trade characters with, or repeats that each start at a separator.
  for (const ok of [String.raw`^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$`, "^[a-z]+(-[a-z]+)*$", String.raw`^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$`, String.raw`^\s*<!doctype[^>]*>`, "[A-Z]+", String.raw`^[A-Za-z_][\w-]*`, String.raw`&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,10}));?`, String.raw`[\u0000-\u001f\u007f]`, String.raw`\r\n?`]) {
    assert.deepEqual(flagged(ok, "i"), [], ok);
  }
});

test("the regex reader finds literals, skips comments, strings and templates, and reads new RegExp strings", () => {
  const code = [
    "const a = /<x[^>]*>/gi; // a comment with /<y[^>]*>/ in it",
    "const b = n / 2 / 3;",
    "/* block /<z[^>]*>/ */ const c = 'not /a regex/';",
    "const d = `inline <script>/<w[^>]*>/</script>`;",
    'const e = new RegExp("<v[^>]*>", "i");',
    "if (/^ok$/.test(s)) return /[/]x/;",
  ].join("\n");
  assert.deepEqual(regexLiterals(code).map((r) => [r.source, r.flags, r.line]), [
    ["<x[^>]*>", "gi", 1],
    ["<v[^>]*>", "i", 5],
    ["^ok$", "", 6],
    ["[/]x", "", 6],
  ]);
});

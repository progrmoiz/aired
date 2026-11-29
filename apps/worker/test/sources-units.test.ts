import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import "./helpers/worker-loader.ts";

const { applyTransform, parseTransform, toRows, getPath } = await import("../src/lib/source-transform.ts");
const { checkSourceUrl, publicIpv4, publicIpv6, safeFetch, assertPublicHost, SourceFetchError } = await import("../src/lib/source-net.ts");
const { encryptSecrets, decryptSecrets, openSecrets, redact, secretNames, SourcesKeyMissing, sourcesKeySet } = await import("../src/lib/source-secrets.ts");
const { parseKind, fetchSource, sheetCsvUrl, notionId, readOnlySql, sourceSummary, secretBinding } = await import("../src/lib/source-kinds.ts");
const { parseSchedule, nextRunAt, backoffMs, describeSchedule } = await import("../src/lib/source-schedule.ts");
const { parseCsv, csvToRows, tableToCsv, tableToXlsx, crc32 } = await import("../src/lib/table-file.ts");
const { SOURCE_LIMITS, BACKOFF_BASE_MS, BACKOFF_MAX_MS } = await import("../src/lib/source-limits.ts");
const { fetchRows, runError } = await import("../src/lib/source-runner.ts");

// --- Transforms ------------------------------------------------------------------

const SALES = [
  { region: "EU", rep: "Ana", amount: 120, status: "won" },
  { region: "US", rep: "Bo", amount: "80", status: "won" },
  { region: "EU", rep: "Cy", amount: 50.5, status: "lost" },
  { region: "US", rep: "Di", amount: 200, status: "won" },
  { region: "APAC", rep: "Ed", amount: null, status: "won" },
];

test("transform: filter, group with sum/count/avg, rename, sort and limit, in that order", () => {
  const t = parseTransform({
    limit: 2,
    sort: [{ field: "Revenue", dir: "desc" }],
    rename: { total: "Revenue" },
    group: { by: ["region"], aggregates: [{ op: "sum", field: "amount", as: "total" }, { op: "count", as: "deals" }, { op: "avg", field: "amount", as: "avg" }] },
    filter: [{ field: "status", op: "eq", value: "won" }],
  });
  assert.ok(t.ok);
  const rows = applyTransform(SALES, t.ok ? t.transform : null);
  assert.deepEqual(rows, [
    { region: "US", Revenue: 280, deals: 2, avg: 140 },
    { region: "EU", Revenue: 120, deals: 1, avg: 120 },
  ]);
});

test("transform: root picks the rows, fields reach inside with dotted paths, sort strings are shorthand", () => {
  const answer = { data: { items: [{ id: 2, fields: { Name: "b" } }, { id: 1, fields: { Name: "a" } }] } };
  const t = parseTransform({ root: "data.items", fields: ["id", "fields.Name"], rename: { "fields.Name": "name" }, sort: "-id" });
  assert.ok(t.ok);
  assert.deepEqual(applyTransform(answer, t.ok ? t.transform : null), [{ id: 2, name: "b" }, { id: 1, name: "a" }]);
  assert.equal(getPath({ a: [{ b: 3 }] }, "a.0.b"), 3);
});

test("transform: every filter op", () => {
  const run = (f: Record<string, unknown>) => {
    const t = parseTransform({ filter: [f] });
    assert.ok(t.ok, JSON.stringify(f));
    return applyTransform(SALES, t.ok ? t.transform : null).map((r) => r.rep);
  };
  assert.deepEqual(run({ field: "amount", op: "gt", value: 100 }), ["Ana", "Di"]);
  assert.deepEqual(run({ field: "amount", op: "lte", value: "80" }), ["Bo", "Cy"]);
  assert.deepEqual(run({ field: "region", op: "ne", value: "EU" }), ["Bo", "Di", "Ed"]);
  assert.deepEqual(run({ field: "rep", op: "contains", value: "a" }), ["Ana"]);
  assert.deepEqual(run({ field: "region", op: "in", value: ["APAC", "US"] }), ["Bo", "Di", "Ed"]);
  assert.deepEqual(run({ field: "amount", op: "missing" }), ["Ed"]);
  assert.equal(run({ field: "amount", op: "exists" }).length, 4);
  assert.deepEqual(run({ field: "amount", op: "gte", value: 200 }), ["Di"]);
  assert.deepEqual(run({ field: "amount", op: "lt", value: 60 }), ["Cy"]);
});

test("transform: min, max and empty values sorting last", () => {
  const t = parseTransform({ group: { by: [], aggregates: [{ op: "min", field: "amount", as: "lo" }, { op: "max", field: "amount", as: "hi" }] } });
  assert.ok(t.ok);
  assert.deepEqual(applyTransform(SALES, t.ok ? t.transform : null), [{ lo: 50.5, hi: 200 }]);
  const s = parseTransform({ sort: ["amount"] });
  assert.ok(s.ok);
  assert.equal(applyTransform(SALES, s.ok ? s.transform : null).at(-1)!.rep, "Ed");
});

test("transform: anything that isn't the declarative shape is refused (no code)", () => {
  for (const bad of [
    "rows.map(r => r)",
    { map: "r => r" },
    { filter: [{ field: "a", op: "eval", value: 1 }] },
    { filter: [{ field: "a", op: "in", value: 1 }] },
    { group: { by: "a", aggregates: [] } },
    { group: { by: ["a"], aggregates: [{ op: "sum" }] } },
    { limit: 0 },
    { sort: [{ field: "a", dir: "up" }] },
    { fields: [1] },
  ]) {
    assert.equal(parseTransform(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(parseTransform({}), { ok: true, transform: null });
  assert.deepEqual(parseTransform(null), { ok: true, transform: null });
});

test("toRows: a list of objects, a header row with lists, a lone object, primitives", () => {
  assert.deepEqual(toRows([["a", "b"], [1, 2]]), [{ a: 1, b: 2 }]);
  assert.deepEqual(toRows({ a: 1 }), [{ a: 1 }]);
  assert.deepEqual(toRows([1, 2]), [{ value: 1 }, { value: 2 }]);
  assert.deepEqual(toRows(null), []);
});

// --- Network safety ----------------------------------------------------------------

test("SSRF: only public https hosts on the default port, without credentials", () => {
  for (const bad of [
    "http://example.com/data.json",
    "ftp://example.com/x",
    "https://user:pass@example.com/",
    "https://example.com:8443/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://0x7f000001/",
    "https://2130706433/",
    "https://10.0.0.8/",
    "https://172.20.1.1/",
    "https://192.168.1.1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:a9fe:a9fe]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://[64:ff9b::a9fe:a9fe]/",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/",
    "https://intranet/",
    "https://aired.test/api/me",
    "https://sub.aired.test/x",
    "https://example.com/cdn-cgi/trace",
  ]) {
    assert.equal(checkSourceUrl(bad, ["aired.test"]).ok, false, bad);
  }
  for (const good of ["https://example.com/data.json", "https://api.github.com/repos/a/b", "https://8.8.8.8/", "https://[2606:4700:4700::1111]/"]) {
    assert.equal(checkSourceUrl(good, ["aired.test"]).ok, true, good);
  }
  assert.equal(publicIpv4("1.1.1.1"), true);
  assert.equal(publicIpv4("198.51.100.7"), false);
  assert.equal(publicIpv6("2001:db8::1"), false);
  assert.equal(publicIpv6("2a00:1450:4001::200e"), true);
});

test("SSRF: a name that resolves to a private address is refused before any request", async () => {
  let fetched = 0;
  const fetcher = (async () => {
    fetched++;
    return new Response("{}");
  }) as unknown as typeof fetch;
  const opts = { deadline: Date.now() + 5000, maxBytes: 1000, ownHosts: [], resolve: async () => ["10.1.2.3"], fetcher };
  await assert.rejects(safeFetch("https://evil.example.com/", {}, opts), (e: InstanceType<typeof SourceFetchError>) => e.code === "blocked_url");
  await assert.rejects(assertPublicHost("x.example.com", async () => ["93.184.216.34", "169.254.169.254"]), /private/);
  await assert.rejects(assertPublicHost("x.example.com", async () => []), /doesn't resolve/);
  assert.equal(fetched, 0);
});

test("SSRF: every redirect is checked again, and redirects to private hosts or http are refused", async () => {
  const seen: string[] = [];
  const fetcher = (async (url: string) => {
    seen.push(url);
    if (url.startsWith("https://good.example.com/")) return new Response(null, { status: 302, headers: { Location: "https://inside.example.com/secret" } });
    if (url.startsWith("https://plain.example.com/")) return new Response(null, { status: 301, headers: { Location: "http://good.example.com/" } });
    if (url.startsWith("https://meta.example.com/")) return new Response(null, { status: 307, headers: { Location: "https://169.254.169.254/" } });
    return new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const resolve = async (h: string) => (h === "inside.example.com" ? ["192.168.0.10"] : ["93.184.216.34"]);
  const opts = { deadline: Date.now() + 5000, maxBytes: 10_000, ownHosts: [], resolve, fetcher };
  await assert.rejects(safeFetch("https://good.example.com/", {}, opts), /private/);
  await assert.rejects(safeFetch("https://plain.example.com/", {}, opts), /https/);
  await assert.rejects(safeFetch("https://meta.example.com/", {}, opts), /private or reserved/);
  assert.ok(!seen.some((u) => u.includes("inside.example.com") || u.includes("169.254")), "never sent to a private host");
  const ok = await safeFetch("https://fine.example.com/x", {}, opts);
  assert.equal(ok.text, '{"ok":true}');
});

test("SSRF: answers over the byte cap and slow answers fail", async () => {
  const big = (async () => new Response("x".repeat(2000))) as unknown as typeof fetch;
  await assert.rejects(safeFetch("https://a.example.com/", {}, { deadline: Date.now() + 5000, maxBytes: 1000, ownHosts: [], resolve: async () => ["1.1.1.1"], fetcher: big }), (e: InstanceType<typeof SourceFetchError>) => e.code === "too_large");
  const slow = ((_: string, init: RequestInit) =>
    new Promise((_r, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("t"), { name: "TimeoutError" }))))) as unknown as typeof fetch;
  // AbortSignal.timeout's timer doesn't hold node's event loop open; this one does.
  const hold = setTimeout(() => {}, 2000);
  await assert.rejects(safeFetch("https://a.example.com/", {}, { deadline: Date.now() + 50, maxBytes: 1000, ownHosts: [], resolve: async () => ["1.1.1.1"], fetcher: slow }), (e: InstanceType<typeof SourceFetchError>) => e.code === "timeout");
  clearTimeout(hold);
});

// --- Secrets ---------------------------------------------------------------------------

const ENV = { SOURCES_KEY: "test-sources-key-0123456789" };

test("secrets: encrypted, bound to their source and address, and only decrypted with the right key", async () => {
  const stored = await encryptSecrets(ENV, "src_aaaaaaaaaaaa", { token: "patSECRET123456.abcdefghijklmnopqrst" }, "airtable:appABCDEFGHIJKLMN");
  assert.match(stored, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!stored.includes("SECRET"));
  assert.deepEqual(await decryptSecrets(ENV, "src_aaaaaaaaaaaa", stored), { token: "patSECRET123456.abcdefghijklmnopqrst" });
  assert.deepEqual(await openSecrets(ENV, "src_aaaaaaaaaaaa", stored), { secrets: { token: "patSECRET123456.abcdefghijklmnopqrst" }, bound: "airtable:appABCDEFGHIJKLMN" });
  await assert.rejects(decryptSecrets(ENV, "src_bbbbbbbbbbbb", stored));
  await assert.rejects(decryptSecrets({ SOURCES_KEY: "another-sources-key-0123456789" }, "src_aaaaaaaaaaaa", stored));
  assert.deepEqual(secretNames({ token: "x", key: "" }), ["token"]);
});

test("secrets: no SOURCES_KEY (or a short one) fails loudly, never falling back to another secret", async () => {
  for (const env of [{}, { SOURCES_KEY: "short" }, { SESSION_SECRET: "test-session-secret-0123456789abcdef" }]) {
    await assert.rejects(encryptSecrets(env as never, "src_aaaaaaaaaaaa", { token: "x" }, "github:a/b"), (e: Error) => e instanceof SourcesKeyMissing && /wrangler secret put SOURCES_KEY/.test(e.message));
  }
  assert.equal(sourcesKeySet({ SOURCES_KEY: "0123456789abcdef" }), true);
});

test("secret bindings: the address a source's secrets may go to", () => {
  assert.equal(secretBinding("url", { url: "https://api.example.com/v1/x?a=1" }), "https://api.example.com");
  assert.equal(secretBinding("airtable", { base: "appABCDEFGHIJKLMN", table: "Other" }), "airtable:appABCDEFGHIJKLMN");
  assert.equal(secretBinding("github", { repo: "Acme/App" }), "github:acme/app");
  assert.equal(secretBinding("postgres_http", { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co" }), "supabase:https://abcdefghijklmnopqrst.supabase.co");
});

test("supabase: a service_role or sb_secret_ key is refused", () => {
  const jwt = (role: string) => `x.${btoa(JSON.stringify({ role })).replace(/=+$/, "")}.y`;
  const cfg = { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders" };
  assert.equal(parseKind("postgres_http", cfg, { key: jwt("service_role") }, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("postgres_http", cfg, { key: "sb_secret_abc123" }, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("postgres_http", cfg, { key: jwt("anon") }, { requireSecrets: true }).ok, true);
  assert.equal(parseKind("postgres_http", cfg, { key: "sb_publishable_abc" }, { requireSecrets: true }).ok, true);
});

test("SSRF: a redirect to another origin carries none of the request's secrets", async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
    if (url.startsWith("https://api.example.com/start")) return new Response(null, { status: 302, headers: { Location: "/same" } });
    if (url.startsWith("https://api.example.com/same")) return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.com/x" } });
    return new Response("[]");
  }) as unknown as typeof fetch;
  const opts = { deadline: Date.now() + 5000, maxBytes: 1000, ownHosts: [], resolve: async () => ["93.184.216.34"], fetcher };
  await safeFetch("https://api.example.com/start", { headers: { Authorization: "Bearer T", "X-Api-Key": "K", apikey: "S", "Neon-Connection-String": "pg://u:p@h", Accept: "application/json", "User-Agent": "aired-data-sources" } }, opts);
  assert.equal(seen[1]!.headers.authorization, "Bearer T", "the same origin keeps them");
  assert.deepEqual(seen[2]!.headers, { accept: "application/json", "user-agent": "aired-data-sources" });
});

test("redact: secret values, their encodings, and anything shaped like a token come out", () => {
  const secrets = { token: "s3cr3t-value/with+chars", "header:X-Api-Key": "k-123456" };
  const msg = `failed for https://api.example.com/x?token=abc123 with s3cr3t-value/with+chars and ${encodeURIComponent("s3cr3t-value/with+chars")} and ${btoa("k-123456")}; Bearer ghp_abcdefghijklmnopqrstuvwxyz0123 postgresql://u:p@host/db`;
  const out = redact(msg, secrets);
  assert.ok(!out.includes("s3cr3t"), out);
  assert.ok(!out.includes("k-123456") && !out.includes(btoa("k-123456")), out);
  assert.ok(!out.includes("abc123"), out);
  assert.ok(!out.includes("ghp_"), out);
  assert.ok(!out.includes("u:p@"), out);
  assert.ok(redact("x".repeat(900)).length <= 500);
});

// --- Kinds -----------------------------------------------------------------------------

test("kinds: settings are checked, secrets kept apart, and secret-looking URL params refused", () => {
  const url = parseKind("url", { url: "https://api.example.com/v1/stats.json" }, { "header:Authorization": "Bearer x", "query:api_key": "k" }, { requireSecrets: true });
  assert.ok(url.ok);
  assert.deepEqual(url.ok && url.config, { url: "https://api.example.com/v1/stats.json", format: "auto" });
  assert.equal(parseKind("url", { url: "https://api.example.com/x?api_key=123" }, {}, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("url", { url: "https://x.example.com/" }, { "header:Host": "evil" }, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("url", { url: "https://x.example.com/" }, { "header:X": "a\r\nb" }, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("airtable", { base: "appABCDEFGHIJKLMN", table: "Sales" }, {}, { requireSecrets: true }).ok, false, "needs a token");
  assert.ok(parseKind("airtable", { base: "appABCDEFGHIJKLMN", table: "Sales", view: "Grid view" }, { token: "pat.x" }, { requireSecrets: true }).ok);
  assert.equal(parseKind("airtable", { base: "nope", table: "Sales" }, { token: "t" }, { requireSecrets: true }).ok, false);
  assert.ok(parseKind("github", { repo: "cloudflare/workers-sdk", resource: "issues", state: "all" }, {}, { requireSecrets: true }).ok);
  assert.equal(parseKind("github", { repo: "not a repo" }, {}, { requireSecrets: true }).ok, false);
  assert.equal(parseKind("notion", { database_id: "x" }, { token: "t" }, { requireSecrets: true }).ok, false);
  assert.equal(notionId("https://www.notion.so/team/Roadmap-0123456789abcdef0123456789abcdef?v=1"), "0123456789abcdef0123456789abcdef");
  assert.equal(parseKind("ftp", {}, {}, { requireSecrets: true }).ok, false);
  assert.equal(sourceSummary("airtable", { table: "Sales", view: "Grid view" }), "Airtable · Sales · Grid view");
  assert.equal(sourceSummary("github", { repo: "a/b", resource: "issues", state: "open" }), "GitHub · a/b · open issues");
});

test("google_sheet: a sheet URL becomes its CSV export; a published link keeps its sheet", () => {
  assert.equal(sheetCsvUrl("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=42"), "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/export?format=csv&gid=42");
  assert.equal(
    sheetCsvUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vSomethingLongEnoughHere0123/pubhtml?gid=7&single=true"),
    "https://docs.google.com/spreadsheets/d/e/2PACX-1vSomethingLongEnoughHere0123/pub?output=csv&gid=7&single=true",
  );
  assert.equal(sheetCsvUrl("https://evil.example.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit"), null);
});

test("postgres_http: only one read-only statement", () => {
  for (const ok of ["SELECT region, sum(amount) FROM sales GROUP BY 1", "with t as (select 1 as a) select * from t;", "select 'insert into x' as label", "select comment, updated_at from reviews", "-- note\nselect 1", "EXPLAIN SELECT 1"]) {
    assert.ok(readOnlySql(ok).ok, ok);
  }
  for (const bad of [
    "delete from sales",
    "select 1; drop table sales",
    "with x as (delete from t returning *) select * from x",
    "select * into backup from sales",
    "select * from sales for update",
    "update sales set a = 1",
    "select pg_sleep(30)",
    "select dblink('host=x', 'select 1')",
    "select $$ ; drop table x $$",
    "explain analyze delete from t",
    "select 'unterminated",
    "vacuum",
    "",
  ]) {
    assert.equal(readOnlySql(bad).ok, false, bad);
  }
  assert.equal(parseKind("postgres_http", { provider: "neon", sql: "select 1" }, { connection_string: "postgresql://u:p@ep-cool-1.us-east-2.aws.neon.tech/db" }, { requireSecrets: true }).ok, true);
  assert.equal(parseKind("postgres_http", { provider: "neon", sql: "select 1" }, { connection_string: "postgresql://u:p@db.internal/db" }, { requireSecrets: true }).ok, false);
  assert.ok(parseKind("postgres_http", { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders", query: "status=eq.open" }, { key: "anon" }, { requireSecrets: true }).ok);
  assert.equal(parseKind("postgres_http", { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders; drop" }, { key: "anon" }, { requireSecrets: true }).ok, false);
});

type Call = { url: string; init: RequestInit };

/** A fetch that answers DNS with a public address and each API from `routes`. */
function mockFetch(routes: Array<[RegExp, (url: string, init: RequestInit) => Response]>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://cloudflare-dns.com/")) {
      return Response.json({ Status: 0, Answer: url.includes("type=A&") || url.endsWith("type=A") ? [{ type: 1, data: "93.184.216.34" }] : [] });
    }
    calls.push({ url, init });
    for (const [re, answer] of routes) if (re.test(url)) return answer(url, init);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const LIMITS = SOURCE_LIMITS.pro;
const ctx = (fetcher: typeof fetch) => ({ deadline: Date.now() + 5000, maxBytes: LIMITS.maxResponseBytes, bytesLeft: { n: LIMITS.maxResponseBytes }, ownHosts: ["aired.test"], resolve: async () => ["93.184.216.34"], fetcher, maxRows: LIMITS.maxRows });

test("url kind: JSON and CSV answers, secret headers and query params sent, never in the config", async () => {
  const m = mockFetch([
    [/\/stats\.json/, () => Response.json({ data: [{ day: "mon", visits: 3 }] })],
    [/\/report\.csv/, () => new Response("day,visits\nmon,3\ntue,\"1,200\"\n", { headers: { "Content-Type": "text/csv" } })],
  ]);
  const j = await fetchSource("url", { url: "https://api.example.com/stats.json", format: "auto" }, { "header:Authorization": "Bearer tok", "query:api_key": "k1" }, ctx(m.fetcher));
  assert.deepEqual(j.data, { data: [{ day: "mon", visits: 3 }] });
  assert.equal((m.calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer tok");
  assert.match(m.calls[0]!.url, /api_key=k1/);
  const c = await fetchSource("url", { url: "https://api.example.com/report.csv", format: "auto" }, {}, ctx(m.fetcher));
  assert.deepEqual(c.data, [{ day: "mon", visits: 3 }, { day: "tue", visits: "1,200" }]);
});

test("google_sheet kind: CSV rows; a sign-in page is a clear error", async () => {
  const m = mockFetch([
    [/\/export\?format=csv/, () => new Response("Name,Score\nA,1\n", { headers: { "Content-Type": "text/csv" } })],
    [/\/d\/e\//, () => new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } })],
  ]);
  const r = await fetchSource("google_sheet", { url: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit" }, {}, ctx(m.fetcher));
  assert.deepEqual(r.data, [{ Name: "A", Score: 1 }]);
  await assert.rejects(fetchSource("google_sheet", { url: "https://docs.google.com/spreadsheets/d/e/2PACX-1vSomethingLongEnoughHere0123/pub" }, {}, ctx(m.fetcher)), /share the sheet/);
});

test("airtable kind: pages through offsets with the token and view; record fields become columns", async () => {
  let page = 0;
  const m = mockFetch([
    [/api\.airtable\.com\/v0\/appABCDEFGHIJKLMN\/Sales/, (url) => {
      page++;
      return Response.json(url.includes("offset=o1") ? { records: [{ id: "rec2", fields: { Name: "B", Amount: 2 } }] } : { records: [{ id: "rec1", fields: { Name: "A", Amount: 1 } }], offset: "o1" });
    }],
  ]);
  const r = await fetchSource("airtable", { base: "appABCDEFGHIJKLMN", table: "Sales", view: "Grid view" }, { token: "patX" }, ctx(m.fetcher));
  assert.deepEqual(r.data, [{ id: "rec1", Name: "A", Amount: 1 }, { id: "rec2", Name: "B", Amount: 2 }]);
  assert.equal(page, 2);
  assert.match(m.calls[0]!.url, /view=Grid\+view/);
  assert.equal((m.calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer patX");
});

test("notion kind: queries the database with the filter, flattens properties", async () => {
  const m = mockFetch([
    [/api\.notion\.com\/v1\/databases\/0123456789abcdef0123456789abcdef\/query/, (_u, init) => {
      const body = JSON.parse(String(init.body));
      assert.deepEqual(body.filter, { property: "Status", status: { equals: "Done" } });
      return Response.json({
        results: [{ id: "p1", properties: { Name: { type: "title", title: [{ plain_text: "Ship" }] }, Points: { type: "number", number: 5 }, Status: { type: "status", status: { name: "Done" } }, Tags: { type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] }, Due: { type: "date", date: { start: "2026-12-01" } } } }],
        has_more: false,
      });
    }],
  ]);
  const r = await fetchSource("notion", { database_id: "0123456789abcdef0123456789abcdef", filter: { property: "Status", status: { equals: "Done" } } }, { token: "ntn_x" }, ctx(m.fetcher));
  assert.deepEqual(r.data, [{ id: "p1", Name: "Ship", Points: 5, Status: "Done", Tags: "a, b", Due: "2026-12-01" }]);
  assert.equal((m.calls[0]!.init.headers as Record<string, string>)["Notion-Version"], "2022-06-28");
  assert.equal(m.calls[0]!.init.method, "POST");
});

test("github kind: repo stats, issues without pull requests (following Link), releases with downloads", async () => {
  const m = mockFetch([
    [/repos\/acme\/app$/, () => Response.json({ full_name: "acme/app", stargazers_count: 10, forks_count: 2, open_issues_count: 3, subscribers_count: 4, language: "TS", license: { spdx_id: "MIT" } })],
    [/repos\/acme\/app\/issues\?state=open&per_page=100$/, () => new Response(JSON.stringify([{ number: 1, title: "Bug", state: "open", user: { login: "x" }, labels: [{ name: "bug" }] }, { number: 2, title: "PR", pull_request: {} }]), { headers: { Link: '<https://api.github.com/repositories/1/issues?page=2>; rel="next"' } })],
    [/repositories\/1\/issues\?page=2/, () => Response.json([{ number: 3, title: "Two", state: "open", user: { login: "y" }, labels: [] }])],
    [/repos\/acme\/app\/releases/, () => Response.json([{ tag_name: "v1", name: "One", published_at: "2026-11-01", assets: [{ download_count: 5 }, { download_count: 7 }] }])],
  ]);
  const stats = await fetchSource("github", { repo: "acme/app", resource: "stats" }, {}, ctx(m.fetcher));
  assert.equal((stats.data as Array<Record<string, unknown>>)[0]!.stars, 10);
  assert.equal((m.calls[0]!.init.headers as Record<string, string>).Authorization, undefined, "no token: no header");
  const issues = await fetchSource("github", { repo: "acme/app", resource: "issues", state: "open" }, { token: "ghp_t" }, ctx(m.fetcher));
  assert.deepEqual((issues.data as Array<Record<string, unknown>>).map((i) => i.number), [1, 3]);
  const rel = await fetchSource("github", { repo: "acme/app", resource: "releases" }, {}, ctx(m.fetcher));
  assert.equal((rel.data as Array<Record<string, unknown>>)[0]!.downloads, 12);
});

test("postgres_http kind: Neon runs in a read-only transaction; Supabase is a GET with the key", async () => {
  const m = mockFetch([
    [/ep-cool-1\.us-east-2\.aws\.neon\.tech\/sql/, () => Response.json({ results: [{ rows: [{ region: "EU", total: 3 }] }] })],
    [/abcdefghijklmnopqrst\.supabase\.co\/rest\/v1\/orders/, () => Response.json([{ id: 1 }])],
  ]);
  const conn = "postgresql://reader:pw@ep-cool-1.us-east-2.aws.neon.tech/db";
  const n = await fetchSource("postgres_http", { provider: "neon", sql: "select 1" }, { connection_string: conn }, ctx(m.fetcher));
  assert.deepEqual(n.data, [{ region: "EU", total: 3 }]);
  const h = m.calls[0]!.init.headers as Record<string, string>;
  assert.equal(h["Neon-Batch-Read-Only"], "true");
  assert.equal(h["Neon-Connection-String"], conn);
  const s = await fetchSource("postgres_http", { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders", select: "id", query: "status=eq.open" }, { key: "anon" }, ctx(m.fetcher));
  assert.deepEqual(s.data, [{ id: 1 }]);
  assert.match(m.calls[1]!.url, /select=id&status=eq\.open/);
  assert.equal(m.calls[1]!.init.method ?? "GET", "GET");
});

test("a run: rows cut to the plan's limit, errors with secrets taken out", async () => {
  const rows = Array.from({ length: 700 }, (_, i) => ({ i }));
  const m = mockFetch([[/many\.json/, () => Response.json(rows)], [/fail/, () => new Response("token tok-SECRET-1 is bad", { status: 401 })]]);
  const got = await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/many.json", format: "json" }, secrets: {}, transform: null }, SOURCE_LIMITS.free, { fetcher: m.fetcher, resolve: async () => ["1.1.1.1"] });
  assert.equal(got.rows.length, SOURCE_LIMITS.free.maxRows);
  assert.match(got.note ?? "", /first 500 of 700/);
  try {
    await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/fail", format: "json" }, secrets: { "header:X-Key": "tok-SECRET-1" }, transform: null }, SOURCE_LIMITS.free, { fetcher: m.fetcher, resolve: async () => ["1.1.1.1"] });
    assert.fail("should throw");
  } catch (err) {
    const msg = runError(err, { "header:X-Key": "tok-SECRET-1" });
    assert.match(msg, /401/);
    assert.match(msg, /Check the token/);
    assert.ok(!msg.includes("SECRET"));
  }
});

// --- Schedules -------------------------------------------------------------------------

test("schedules: parse, next run in UTC, words, and backoff that doubles up to a day", () => {
  assert.deepEqual(parseSchedule({ schedule: "daily", at: "09:30" }), { ok: true, schedule: "daily@09:30", kind: "daily" });
  assert.deepEqual(parseSchedule({ schedule: "weekly", day: "fri", at: "18:00" }), { ok: true, schedule: "weekly@5@18:00", kind: "weekly" });
  assert.deepEqual(parseSchedule({ schedule: "weekly@5@18:00" }), { ok: true, schedule: "weekly@5@18:00", kind: "weekly" });
  assert.equal(parseSchedule({ schedule: "every-second" }).ok, false);
  assert.equal(parseSchedule({ schedule: "daily", at: "25:00" }).ok, false);
  const t = Date.UTC(2026, 10, 29, 10, 0); // a Sunday
  assert.equal(nextRunAt("manual", t), null);
  assert.equal(nextRunAt("5m", t), t + 300_000);
  assert.equal(nextRunAt("daily@09:30", t), Date.UTC(2026, 10, 30, 9, 30));
  assert.equal(nextRunAt("daily@11:00", t), Date.UTC(2026, 10, 29, 11, 0));
  assert.equal(nextRunAt("weekly@5@18:00", t), Date.UTC(2026, 11, 4, 18, 0));
  assert.equal(nextRunAt("weekly@0@09:00", t), Date.UTC(2026, 11, 6, 9, 0));
  assert.equal(describeSchedule("weekly@5@18:00"), "Fridays at 18:00 UTC");
  assert.equal(backoffMs(1), BACKOFF_BASE_MS);
  assert.equal(backoffMs(2), BACKOFF_BASE_MS * 2);
  assert.equal(backoffMs(30), BACKOFF_MAX_MS);
});

test("limits: Free refreshes daily or by hand with few sources; Pro every 5 minutes with more", () => {
  assert.deepEqual([...SOURCE_LIMITS.free.schedules], ["manual", "daily", "weekly"]);
  assert.ok(SOURCE_LIMITS.pro.schedules.includes("5m"));
  assert.ok(SOURCE_LIMITS.pro.sourcesPerPage > SOURCE_LIMITS.free.sourcesPerPage);
  assert.ok(SOURCE_LIMITS.pro.maxRows > SOURCE_LIMITS.free.maxRows);
});

// --- Files -----------------------------------------------------------------------------

test("CSV: parsed with quotes and CRLF; written formula-safe", async () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n'), [["a", "b"], ["x, y", 'say "hi"']]);
  assert.deepEqual(parseCsv("a;b\n1;2\n"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(csvToRows("﻿n,n,\n1,2,3\n"), [{ n: 1, n_2: 2, column_3: 3 }]);
  assert.equal(tableToCsv(["a", "b"], [["=HYPERLINK(\"x\")", -5], [null, "ok"]]), '"a","b"\r\n"\'=HYPERLINK(""x"")",-5\r\n,"ok"\r\n');
  // Semicolon locales: a ; inside a cell can't start a new cell, and a formula after spaces or a separator stays text.
  assert.equal(tableToCsv(["note"], [["x;=1+1"], ["  =cmd()"], ["a\t@SUM(A1)"]]), '"note"\r\n"x;=1+1"\r\n"\'  =cmd()"\r\n"a\t@SUM(A1)"\r\n');
  // The shared cell writer (also the responses export) quotes ; and tabs and catches formulas after spaces.
  const { csvCell } = await import("../src/lib/collect-csv.ts");
  assert.equal(csvCell("a;b"), '"a;b"');
  assert.equal(csvCell("a\tb"), '"a\tb"');
  assert.equal(csvCell("  =1+1"), "'  =1+1");
  assert.equal(csvCell("plain"), "plain");
});

/** The files in a zip, by name (stored or deflated). */
function unzip(buf: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 0;
  while (v.getUint32(at, true) === 0x04034b50) {
    const method = v.getUint16(at + 8, true);
    const crc = v.getUint32(at + 14, true);
    const size = v.getUint32(at + 18, true);
    const nameLen = v.getUint16(at + 26, true);
    const extra = v.getUint16(at + 28, true);
    const name = new TextDecoder().decode(buf.slice(at + 30, at + 30 + nameLen));
    const body = buf.slice(at + 30 + nameLen + extra, at + 30 + nameLen + extra + size);
    const data = method === 8 ? new Uint8Array(inflateRawSync(body)) : body;
    assert.equal(crc32(data), crc, `crc of ${name}`);
    out.set(name, new TextDecoder().decode(data));
    at += 30 + nameLen + extra + size;
  }
  return out;
}

test("XLSX: a valid zip with a workbook, a bold header and typed cells; strings never formulas", async () => {
  const file = await tableToXlsx(["Name", "Amount", "Paid"], [["=1+1", 12.5, true], ["<b>&", null, false]], "Sales/Q4");
  assert.equal(file[0], 0x50);
  assert.equal(file[1], 0x4b);
  const parts = unzip(file);
  for (const p of ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"]) assert.ok(parts.has(p), p);
  const sheet = parts.get("xl/worksheets/sheet1.xml")!;
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">Name<\/t>/);
  assert.match(sheet, /<c r="B2"><v>12.5<\/v><\/c>/);
  assert.match(sheet, /<c r="C2" t="b"><v>1<\/v><\/c>/);
  assert.match(sheet, /<t xml:space="preserve">=1\+1<\/t>/, "a string, not a <f> formula");
  assert.ok(!sheet.includes("<f>"));
  assert.match(sheet, /&lt;b&gt;&amp;/);
  assert.match(parts.get("xl/workbook.xml")!, /name="Sales Q4"/);
});

test("a run: a grouping transform counts every row of the source, not just the rows the plan keeps", async () => {
  const csv = "weather,temp\n" + Array.from({ length: 1200 }, (_, i) => `${i % 3 === 0 ? "sun" : "rain"},${i % 10}`).join("\n") + "\n";
  const m = mockFetch([[/w\.csv/, () => new Response(csv, { headers: { "Content-Type": "text/csv" } })]]);
  const t = parseTransform({ group: { by: ["weather"], aggregates: [{ op: "count", as: "days" }] }, sort: "-days" });
  assert.ok(t.ok);
  const got = await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/w.csv", format: "auto" }, secrets: {}, transform: t.ok ? t.transform : null }, SOURCE_LIMITS.free, { fetcher: m.fetcher, resolve: async () => ["1.1.1.1"] });
  assert.deepEqual(got.rows, [{ weather: "rain", days: 800 }, { weather: "sun", days: 400 }]);
  assert.equal(got.note, undefined);
  // Without a transform that reduces, only the kept rows are read, and the run says the file had more.
  const plain = await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/w.csv", format: "auto" }, secrets: {}, transform: null }, SOURCE_LIMITS.free, { fetcher: m.fetcher, resolve: async () => ["1.1.1.1"] });
  assert.equal(plain.rows.length, SOURCE_LIMITS.free.maxRows);
  assert.match(plain.note ?? "", /first 500 rows; the file has more/);
});

test("a run: a huge JSON list is cut right after its root, before rows are built", async () => {
  const big = { data: { items: Array.from({ length: 60_000 }, (_, i) => ({ i, kind: i % 2 ? "odd" : "even" })) } };
  const m = mockFetch([[/big\.json/, () => Response.json(big)]]);
  const deps = { fetcher: m.fetcher, resolve: async () => ["1.1.1.1"] };
  const plain = await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/big.json", format: "json" }, secrets: {}, transform: { root: "data.items" } }, SOURCE_LIMITS.free, deps);
  assert.equal(plain.rows.length, SOURCE_LIMITS.free.maxRows);
  assert.match(plain.note ?? "", /first 500 of 60000 rows/);
  const t = parseTransform({ root: "data.items", group: { by: ["kind"], aggregates: [{ op: "count", as: "n" }] } });
  assert.ok(t.ok);
  const grouped = await fetchRows({}, { kind: "url", config: { url: "https://x.example.com/big.json", format: "json" }, secrets: {}, transform: t.ok ? t.transform : null }, SOURCE_LIMITS.pro, deps);
  assert.deepEqual(grouped.rows, [{ kind: "even", n: 25_000 }, { kind: "odd", n: 25_000 }]);
  assert.match(grouped.note ?? "", /first 50000 of 60000 rows/);
});

test("review fixes: quoted SQL functions, the workers.dev self host, dotted repo parts, credential-looking URL parameters", async () => {
  for (const bad of ['select "pg_sleep"(30)', 'select "pg_catalog"."pg_sleep" (1)', 'select "set_config"(\'a\', \'b\', false)']) assert.equal(readOnlySql(bad).ok, false, bad);
  assert.ok(readOnlySql('select "Total" from "Sales"').ok, "quoted column and table names are fine");
  for (const bad of ["https://aired.someone.workers.dev/api/me", "https://abc123-aired.someone.workers.dev/x"]) assert.equal(checkSourceUrl(bad).ok, false, bad);
  assert.ok(checkSourceUrl("https://my-json.someone.workers.dev/x").ok, "other workers are fine");
  for (const repo of ["../x", "a/..", "./b", "a/.github", ".x/y"]) assert.equal(parseKind("github", { repo }, {}, { requireSecrets: true }).ok, false, repo);
  assert.ok(parseKind("github", { repo: "vercel/next.js" }, {}, { requireSecrets: true }).ok);
  const { secretParam } = await import("../src/lib/source-kinds.ts");
  for (const name of ["api_key", "access_token", "X-Amz-Signature", "x-goog-credential", "client_secret", "sessionId", "authToken", "sig", "my-password"]) assert.equal(secretParam(name), true, name);
  for (const name of ["page", "limit", "format", "sort", "region"]) assert.equal(secretParam(name), false, name);
  assert.equal(parseKind("url", { url: "https://s3.example.com/f.csv?X-Amz-Signature=abc" }, {}, { requireSecrets: true }).ok, false);
});

test("url kind: JSON served as text/plain (GitHub raw files) is read as JSON, CSV as text/plain still as CSV", async () => {
  const m = mockFetch([
    [/cars\.json/, () => new Response('[\n  {"Name":"a","Origin":"USA"},\n  {"Name":"b","Origin":"Japan"}\n]', { headers: { "Content-Type": "text/plain; charset=utf-8" } })],
    [/plain\.txt/, () => new Response("a,b\n1,2\n", { headers: { "Content-Type": "text/plain" } })],
  ]);
  const j = await fetchSource("url", { url: "https://raw.example.com/cars.json", format: "auto" }, {}, ctx(m.fetcher));
  assert.deepEqual(j.data, [{ Name: "a", Origin: "USA" }, { Name: "b", Origin: "Japan" }]);
  const c = await fetchSource("url", { url: "https://raw.example.com/plain.txt", format: "auto" }, {}, ctx(m.fetcher));
  assert.deepEqual(c.data, [{ a: 1, b: 2 }]);
});

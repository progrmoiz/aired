import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";

// The CLI's aired source / aired push / aired schedule helpers (apps/cli), and
// the MCP tools both servers register for data sources.
const { sourceBody, parseStaleAfter, sourceRows } = await import("../../cli/src/lib/source-flags.ts");
const { cronFor, scheduleSnippets, agentPrompt, shellQuote } = await import("../../cli/src/lib/schedule-snippets.ts");
const { parseKind } = await import("../src/lib/source-kinds.ts");

test("aired source add: flags become the kind's config, with secrets kept apart", () => {
  const air = sourceBody({ name: "sales", kind: "airtable", base: "appABCDEFGHIJKLMN", table: "Sales", view: "Grid view", tokenEnv: "AT" }, { AT: "patX.y" });
  assert.deepEqual(air, { kind: "airtable", name: "sales", config: { base: "appABCDEFGHIJKLMN", table: "Sales", view: "Grid view" }, secrets: { token: "patX.y" } });
  assert.ok(parseKind("airtable", air.config, air.secrets, { requireSecrets: true }).ok, "the API takes it");
  const url = sourceBody({ name: "kpis", url: "https://api.example.com/kpis.json", header: ["Authorization: Bearer t"], param: ["api_key=k"], schedule: "daily", at: "09:00", staleAfter: "1h" });
  assert.deepEqual(url, {
    kind: "url",
    name: "kpis",
    config: { url: "https://api.example.com/kpis.json" },
    secrets: { "header:Authorization": "Bearer t", "query:api_key": "k" },
    schedule: "daily",
    at: "09:00",
    stale_after: 3600,
  });
  const neon = sourceBody({ name: "q", kind: "postgres_http", provider: "neon", sql: "select 1", secretEnv: ["connection_string=PG"] }, { PG: "postgresql://r:p@ep-x.neon.tech/db" });
  assert.deepEqual(neon.secrets, { connection_string: "postgresql://r:p@ep-x.neon.tech/db" });
  const supa = sourceBody({ name: "o", kind: "postgres_http", provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders", filter: "status=eq.open", token: "anon" });
  assert.deepEqual(supa.config, { provider: "supabase", url: "https://abcdefghijklmnopqrst.supabase.co", table: "orders", query: "status=eq.open" });
  assert.deepEqual(supa.secrets, { key: "anon" });
  const gh = sourceBody({ name: "issues", kind: "github", repo: "a/b", resource: "issues", state: "all", run: false, transform: '{"limit":5}' });
  assert.deepEqual(gh, { kind: "github", name: "issues", config: { repo: "a/b", resource: "issues", state: "all" }, transform: { limit: 5 }, run: false });
  assert.throws(() => sourceBody({ kind: "ftp" }), /--kind/);
  assert.throws(() => sourceBody({ kind: "airtable", tokenEnv: "NOPE" }, {}), /\$NOPE is empty/);
  assert.throws(() => sourceBody({ header: ["no-colon"] }), /--header/);
  assert.throws(() => sourceBody({ transform: "{bad" }), /--transform/);
  assert.equal(parseStaleAfter("30m"), 1800);
  assert.equal(parseStaleAfter("off"), 0);
  assert.equal(parseStaleAfter("soon"), null);
});

test("aired source tools: a server's names and descriptions can't send terminal control codes", async () => {
  const { toolRows } = await import("../../cli/src/lib/source-flags.ts");
  const [row] = toolRows([{ name: "delete\u001b[2J\u001b[1;1Hall", title: null, description: "Wipes\u001b]0;pwned\u0007 it\u009b", input_schema: { properties: { "x\u001b[31m": {} } }, read_only: "no" }]);
  assert.equal(row!.tool, "delete[2J[1;1Hall");
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(JSON.stringify(Object.values(row!)).replace(/\\u/g, "")), JSON.stringify(row));
  assert.equal(row!.read_only, "no (refused)");
});

test("aired source list: rows say where the data comes from and how fresh it is", () => {
  const [row] = sourceRows([{ id: "src_aaaaaaaaaaaa", name: "sales", summary: "Airtable · Sales", status: "error", rows: 3, schedule_text: "Daily at 06:00 UTC", last_ok_at: new Date(Date.now() - 5 * 60_000).toISOString(), last_error: "The source answered 401.", next_run_at: null, secrets: ["token"], columns: [] }]);
  assert.deepEqual(row, { name: "sales", id: "src_aaaaaaaaaaaa", from: "Airtable · Sales", status: "error: The source answered 401.", rows: "3", updated: "5 min ago", schedule: "Daily at 06:00 UTC" });
});

test("aired schedule: cron expressions, and snippets that run an agent then push with aired push", () => {
  assert.equal(cronFor(undefined, undefined, undefined, undefined), "0 6 * * *");
  assert.equal(cronFor("daily", "08:30", undefined, undefined), "30 8 * * *");
  assert.equal(cronFor("weekly", "17:00", "fri", undefined), "0 17 * * 5");
  assert.equal(cronFor("hourly", undefined, undefined, undefined), "0 * * * *");
  assert.equal(cronFor(undefined, undefined, undefined, "*/10 * * * *"), "*/10 * * * *");
  assert.throws(() => cronFor("yearly", undefined, undefined, undefined));
  assert.throws(() => cronFor(undefined, undefined, undefined, "every day"));
  const s = scheduleSnippets({ id: "abc123", task: "Sum 100% of this week's sales", cron: "0 6 * * *", agent: "claude", dataset: "weekly", apiUrl: "https://aired.sh" });
  assert.match(s.cron, /^# Sum/);
  assert.match(s.cron, /0 6 \* \* \* mkdir -p .* && claude -p .* && npx -y aired push abc123 aired-data\.json --dataset weekly >> /);
  assert.ok(s.cron.includes("100\\%"), "crontab needs % escaped");
  assert.match(s.github, /cron: "0 6 \* \* \*"/);
  assert.match(s.github, /secrets\.AIRED_API_KEY/);
  assert.match(s.github, /run: npx -y aired push abc123 aired-data\.json --dataset weekly/);
  assert.match(s.routine, /--dataset weekly/);
  const whole = scheduleSnippets({ id: "abc123", task: "Summarise", cron: "0 6 * * *", agent: "codex", apiUrl: "http://127.0.0.1:8787" });
  assert.match(whole.cron, /codex exec --full-auto/);
  assert.match(whole.cron, /npx -y aired --api-url http:\/\/127\.0\.0\.1:8787 push abc123 aired-data\.json >> /);
  assert.match(whole.routine, /update_data tool with id "abc123"/);
  assert.match(agentPrompt("Count tickets", "f.json", "t"), /^Count tickets\. Write the result to f\.json as a JSON list/);
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("both MCP servers register the data source tools from one shared file", async () => {
  const { readFileSync } = await import("node:fs");
  const shared = readFileSync(new URL("../src/lib/mcp-sources.ts", import.meta.url), "utf8");
  const tools = [...shared.matchAll(/registerTool\(\s*"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(tools, ["add_source", "list_sources", "refresh_source", "remove_source", "list_source_tools", "connect_source_server", "get_source_runs"]);
  for (const f of ["../src/routes/mcp.ts", "../../mcp/src/index.ts"]) assert.match(readFileSync(new URL(f, import.meta.url), "utf8"), /registerSourceTools\(server, \{/);
  // Every tool has a title and the four hints.
  for (const m of shared.matchAll(/annotations: \{([^}]*)\}/g)) {
    for (const hint of ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.ok(m[1]!.includes(hint), hint);
  }
});

test("aired new dashboard-live: a starter that reads a named dataset and marks its figures", async () => {
  const { getTemplate, TEMPLATE_NAMES } = await import("@aired/core");
  assert.ok(TEMPLATE_NAMES.includes("dashboard-live"));
  const t = getTemplate("dashboard-live")!;
  assert.equal(t.format, "html");
  assert.equal(t.filename, "dashboard-live.html");
  for (const want of ['aired.data.subscribe("sales"', 'data-source="sales" data-field="amount"', 'data-aired-updated="sales"', "<table>"]) assert.ok(t.content.includes(want), want);
  assert.ok(t.rules.some((r) => r.includes("add_source")));
  assert.equal(getTemplate("dashboardlive")?.name, "dashboard-live");
});

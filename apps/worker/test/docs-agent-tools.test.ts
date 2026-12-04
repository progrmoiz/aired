import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { skillsText } from "./helpers/skills.ts";

/** The aired skills: every file under apps/cli/skills. */
const SKILLS = "apps/cli skills";
const read = (f: string) => (f === SKILLS ? skillsText() : readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8"));
const toolsIn = (code: string) => [...code.matchAll(/registerTool\(\s*"(\w+)"/g)].map((m) => m[1]!);

test("the docs name every MCP tool both servers register", () => {
  // get_template and the data source tools are registered from files both servers share.
  const shared = [...toolsIn(read("apps/worker/src/lib/mcp-templates.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-sources.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-opens.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-brand.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-ds-versions.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-site.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-rooms.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-domains.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-closing.ts")), ...toolsIn(read("apps/worker/src/lib/mcp-alerts.ts"))];
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-site.ts")), ["publish_site"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-rooms.ts")), ["publish_document", "list_rooms", "create_room", "update_room", "get_room_activity"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-domains.ts")), ["add_domain", "list_domains", "domain_status", "set_domain_page", "remove_domain"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-brand.ts")), ["get_brand_kit", "set_brand_kit", "list_design_systems", "get_design_system", "set_design_system", "import_design_system", "upload_design_system_file", "delete_design_system_file", "set_design_system_components", "list_design_system_comments", "reply_design_system_comment", "resolve_design_system_comment"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-ds-versions.ts")), ["list_design_system_versions", "get_design_system_version", "restore_design_system_version"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-opens.ts")), ["create_recipient_link", "list_recipient_links"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-closing.ts")), ["set_closing_tools", "list_acceptances", "list_leads"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-alerts.ts")), ["get_reading_map", "list_alert_channels", "add_alert_channel", "set_digest"]);
  assert.deepEqual(toolsIn(read("apps/worker/src/lib/mcp-sources.ts")), ["add_source", "list_sources", "refresh_source", "remove_source", "list_source_tools", "connect_source_server", "get_source_runs"]);
  const hosted = [...toolsIn(read("apps/worker/src/routes/mcp.ts")), ...shared];
  const stdio = [...toolsIn(read("apps/mcp/src/index.ts")), ...shared];
  assert.ok(hosted.length >= 8 && stdio.length >= 4);
  const docs = read("apps/web/docs.html");
  const table = docs.slice(docs.indexOf('id="mcp-tools"'), docs.indexOf("Tool: <code>publish_html</code>"));
  for (const t of hosted) {
    assert.ok(table.includes(`<td><code>${t}</code></td>`), `docs.html tools table misses ${t}`);
    assert.ok(read("apps/web/llms-full.txt").includes(t), `llms-full.txt misses ${t}`);
  }
  for (const t of stdio) assert.ok(read(SKILLS).includes(`\`${t}\``), `the skills miss ${t}`);
  const agent = JSON.parse(read("apps/web/.well-known/agent.json")) as { mcp: { tools: string[] } };
  assert.deepEqual([...agent.mcp.tools].sort(), [...hosted].sort());
});

test("the docs cover aired set, aired feedback and their endpoints", () => {
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt"]) {
    const s = read(f);
    for (const want of ["aired set", "aired feedback", "set_options", "get_page", "send_feedback"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["/api/pages/:id/details", "/api/feedback", "PATCH"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  // The bounds the docs give are the ones the code enforces.
  const opts = read("apps/worker/src/lib/page-options.ts");
  assert.match(opts, /TITLE_MAX = 200;/);
  assert.match(opts, /PIN_MIN = 4;\nexport const PIN_MAX = 64;/);
  assert.match(opts, /TTL_MIN = 60;\nexport const TTL_MAX = 365 \* 24 \* 60 \* 60;/);
  assert.match(opts, /READS_MAX = 1_000_000;/);
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt"]) {
    const s = read(f);
    assert.ok(s.includes("31536000") && s.includes("4–64") && s.includes("1000000"), `${f} bounds`);
  }
  assert.match(read("apps/worker/src/lib/feedback.ts"), /FEEDBACK_PER_HOUR = 10;/);
  assert.match(read("apps/web/llms.txt"), /10 an hour per caller/);
});

test("the CLI, its MCP server and the registry entry say 1.19.0", () => {
  assert.equal(JSON.parse(read("apps/cli/package.json")).version, "1.19.0");
  assert.equal(JSON.parse(read("server.json")).version, "1.19.0");
  assert.match(read("apps/worker/src/routes/mcp.ts"), /name: "aired",\s*version: "1\.19\.0",/);
});

test("the docs cover aired check, check_page, its endpoint, the prompts and the resources", async () => {
  const { PROMPTS, SKILL_URI, PAGE_URI_TEMPLATE } = await import("../src/lib/mcp-extras.ts");
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["aired check", "check_page", SKILL_URI, PAGE_URI_TEMPLATE, ...PROMPTS.map((p) => p.name)]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["/api/pages/:id/check", "/api/pages/:id/source", "check_budget"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  // The limits the docs give are the ones the code has.
  assert.match(read("apps/worker/src/lib/page-check.ts"), /DEFAULT_CHECK_BUDGET_MS = 10 \* 60 \* 1000;/);
  assert.match(read("apps/worker/src/lib/mcp-extras.ts"), /RESOURCE_LIST_MAX = 50;/);
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms-full.txt"]) assert.match(read(f), /10 minutes/, f);
});

test("the docs cover aired pdf, export_pdf, allow_pdf, the PDF endpoints and the PDF budget", () => {
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["aired pdf", "export_pdf", "allow_pdf", "--allow-pdf", "pdf_budget", "download_url"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["/api/pages/:id/pdf", "/p/:id/pdf", "pdf_busy", "owner_required"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  // The PDF budget the docs give is the one the code has.
  assert.match(read("apps/worker/src/lib/pdf-export.ts"), /DEFAULT_PDF_BUDGET_MS = 20 \* 60 \* 1000;/);
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) assert.match(read(f), /20 minutes of browser time/, f);
  // The download link lasts 15 minutes too, and the agent manifest lists the tool.
  assert.match(read("apps/worker/src/lib/mcp-shapes.ts"), /download_url: z\.string\(\)\.describe\("The PDF; works for 15 minutes/);
  assert.ok((JSON.parse(read("apps/web/.well-known/agent.json")) as { mcp: { tools: string[] } }).mcp.tools.includes("export_pdf"));
});

test("the docs cover Markdown, decks, speaker notes, templates and the slides guide", async () => {
  const { TEMPLATES } = await import("@aired/core");
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["markdown", "type: deck", "/presenter", "get_template", "#/3", '<meta name="aired" content="deck">'.replace(/</g, f.endsWith(".html") ? "&lt;" : "<").replace(/>/g, f.endsWith(".html") ? "&gt;" : ">"), ...TEMPLATES.map((t) => t.name)]) {
      assert.ok(s.toLowerCase().includes(want.toLowerCase()), `${f} misses ${want}`);
    }
  }
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt"]) assert.ok(read(f).includes("aired new"), `${f} misses aired new`);
  // get_template is registered on both servers, outside routes/mcp.ts.
  assert.match(read("apps/worker/src/routes/mcp.ts"), /registerTemplateTool\(server\)/);
  assert.match(read("apps/mcp/src/index.ts"), /registerTemplateTool\(server\)/);
  assert.match(read("apps/worker/src/lib/mcp-templates.ts"), /registerTool\(\s*"get_template"/);
  // The guide page exists, is in the sitemap and the footer.
  const guide = read("apps/web/share-slides.html");
  assert.match(guide, /<link rel="canonical" href="https:\/\/aired\.sh\/share-slides" \/>/);
  assert.ok(read("apps/web/sitemap.xml").includes("<loc>https://aired.sh/share-slides</loc>"));
  assert.ok(read("apps/web/index.html").includes('<a href="/share-slides">Share slides</a>'));
});

test("the docs cover live data sources: kinds, tools, commands, endpoints, the page API and the limits", async () => {
  const { SOURCE_LIMITS } = await import("../src/lib/source-limits.ts");
  for (const f of ["apps/web/docs.html", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["live-data-sources", "google_sheet", "airtable", "notion", "github", "postgres_http", "aired source add", "aired schedule", "aired push", "data-source=", "data-aired-updated", "allow_table_download", "data_panel", "stale_after"]) {
      assert.ok(s.includes(want), `${f} misses ${want}`);
    }
  }
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt"]) {
    const s = read(f);
    for (const want of ["/api/pages/:id/sources", "/api/pages/:id/sources/test", "/api/pages/:id/sources/:sid/runs", "/api/pages/:id/datasets/:name", "/api/pages/:id/data-settings"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  // The limits table says what the config enforces.
  const docs = read("apps/web/docs.html");
  const { free, pro } = SOURCE_LIMITS;
  const n = (x: number) => x.toLocaleString("en-US");
  for (const row of [
    `<td>Sources per page</td><td>${free.sourcesPerPage}</td><td>${pro.sourcesPerPage}</td>`,
    `<td>Sources per account</td><td>${free.sourcesPerAccount}</td><td>${pro.sourcesPerAccount}</td>`,
    `<td>Refreshes per source a day</td><td>${free.refreshesPerDay}</td><td>${pro.refreshesPerDay}</td>`,
    `<td>Rows kept per source</td><td>${n(free.maxRows)}</td><td>${n(pro.maxRows)}</td>`,
    `<td>Answer size read</td><td>${free.maxResponseBytes / 1024 / 1024} MB</td><td>${pro.maxResponseBytes / 1024 / 1024} MB</td>`,
    `<td>Time per refresh</td><td>${free.timeoutMs / 1000} seconds</td><td>${pro.timeoutMs / 1000} seconds</td>`,
  ]) assert.ok(docs.includes(row), row);
  const skill = read("apps/cli/skills/aired-dashboard/SKILL.md");
  for (const row of [
    `| Sources | ${free.sourcesPerPage} a page, ${free.sourcesPerAccount} an account | ${pro.sourcesPerPage} a page, ${pro.sourcesPerAccount} an account |`,
    `| Refreshes per source | ${free.refreshesPerDay} a day | ${pro.refreshesPerDay} a day |`,
    `| Rows kept per source | ${free.maxRows} | ${n(pro.maxRows)} |`,
  ]) assert.ok(skill.includes(row), row);
  for (const want of ["add_source", "aired.data.subscribe(\"sales\"", "data-source=", "data-aired-updated", "aired schedule"]) assert.ok(skill.includes(want), want);
});

test("the docs say hiding the Data button doesn't hide the data, warn about service_role keys, and name SOURCES_KEY", () => {
  const docs = read("apps/web/docs.html");
  assert.match(docs, /Hiding the button doesn't hide the data/);
  assert.match(docs, /service_role/);
  assert.match(docs, /SOURCES_KEY/);
  assert.match(read("README.md"), /wrangler secret put SOURCES_KEY/);
  assert.match(read("apps/dashboard/src/components/sources/data-settings-card.tsx"), /the page still gets the rows/);
});

test("the docs cover webhooks, Slack, the digest and the reading map, with the numbers the code has", async () => {
  const L = await import("../src/lib/alert-limits.ts");
  for (const f of [SKILLS, "apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt", "README.md"]) {
    const s = read(f);
    for (const want of ["aired webhooks", "aired slack", "aired digest", "aired reading", "X-Aired-Signature"]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  for (const f of ["apps/web/docs.html", "apps/web/llms.txt", "apps/web/llms-full.txt"]) {
    const s = read(f);
    for (const want of ["/api/pages/:id/reading", "/api/me/alerts", "/api/me/alerts/channels/:channel", "/api/me/digest", ...L.ALERT_EVENTS]) assert.ok(s.includes(want), `${f} misses ${want}`);
  }
  // Retries, pausing and the verification snippet match lib/alert-limits.ts and lib/alert-channels.ts.
  assert.deepEqual(L.DELIVERY_BACKOFF_MS, [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]);
  assert.equal(L.PAUSE_AFTER_FAILURES, 15);
  assert.equal(L.DELIVERY_TIMEOUT_MS, 5000);
  for (const f of ["apps/web/docs.html", "apps/web/llms-full.txt"]) {
    const s = read(f);
    assert.match(s, /1 min(ute)?, 5 min(utes)?, 30 min(utes)?, 2 h(ours)? and 6 h(ours)?/, f);
    assert.ok(s.includes("15 failures in a row"), f);
    assert.ok(s.includes('createHmac("sha256", secret).update(`${t}.${raw}`)'), `${f} has the verification snippet`);
  }
  const p = read("apps/web/privacy.html");
  assert.match(p, /isn't recorded at all if your browser sends Do Not Track or Global Privacy Control/);
  assert.match(p, /log of delivery attempts[^<]*never what was sent[^<]*30 days/);
  assert.match(p, /stored encrypted/);
  assert.match(p, /digest email[^<]*own account email[^<]*link to turn it off/);
});

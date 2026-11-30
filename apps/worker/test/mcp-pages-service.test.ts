import { setup } from "./helpers/hosted-mcp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

// The hosted MCP writes no page itself: anonymous publishes go through the
// API's publish route too (lib/pages-service.ts), so its rules apply.

test("an anonymous MCP publish is counted by the API's durable publish limit", async () => {
  const s = setup();
  const anon = await s.mcp();
  const res = await anon("publish_html", { html: "<h1>Hi</h1>" });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0]!.text, /^Published to https:\/\/aired\.sh\/p\/\S+\nUpdate token: at_/);
  assert.match(res.content[0]!.text, /Lasts 30 days, sign in free to keep it: https:\/\/aired\.sh\//);
  assert.equal(res.structuredContent?.owner, null);
  assert.equal(res.structuredContent?.version, 1);
  const rows = s.d1.raw.prepare("SELECT count(*) AS n FROM rate_limits WHERE bucket LIKE 'rl:ip:%'").get() as { n: number };
  assert.equal(rows.n, 1);
});

test("an anonymous MCP publish gets the API's own size error and refusals", async () => {
  const s = setup();
  const anon = await s.mcp();
  const big = await anon("publish_html", { html: `<p>${"x".repeat(2 * 1024 * 1024 + 10)}</p>` });
  assert.equal(big.isError, true);
  const api = await s.send("POST", "/api/publish", { html: `<p>${"x".repeat(2 * 1024 * 1024 + 10)}</p>` });
  assert.equal(api.status, 400);
  assert.equal(big.content[0]!.text, api.body.error.message);
  // An id with no token anonymously: refused, not a new page at a different URL.
  const byId = await anon("publish_html", { id: "abc123", html: "<p>x</p>" });
  assert.equal(byId.isError, true);
  assert.match(byId.content[0]!.text, /update_token/);
  assert.equal((s.d1.raw.prepare("SELECT count(*) AS n FROM pages").get() as { n: number }).n, 0);
});

test("an anonymous MCP update by token answers like before, through the API", async () => {
  const s = setup();
  const anon = await s.mcp();
  const first = await anon("publish_html", { html: "<h1>One</h1>" });
  const { id, update_token } = first.structuredContent as { id: string; update_token: string };
  const upd = await anon("publish_html", { id, update_token, html: "<h1>Two</h1>" });
  assert.equal(upd.isError, undefined);
  assert.equal(upd.content[0]!.text, `Updated https://aired.sh/p/${id}\nUpdate token: ${update_token}\nPass update_token and id to update again.`);
  assert.equal(upd.structuredContent?.updated, true);
  const wrong = await anon("publish_html", { id, update_token: "at_wrong", html: "<h1>Three</h1>" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0]!.text, /Invalid update token/);
});

test("the Free-plan rules reach agents: a PIN without an account says sign in first; a Free account's 26th forever page says publish with an expiry, with the Pro link", async () => {
  const s = setup();
  const anon = await s.mcp();
  const pinned = await anon("publish_html", { html: "<h1>Hi</h1>", pin: "4821" });
  assert.equal(pinned.isError, true);
  assert.match(pinned.content[0]!.text, /Pages published without an account can't have a password\. Sign in first/);
  assert.match(pinned.content[0]!.text, /Sign in required: add aired as a connector/);
  const forever = await anon("publish_html", { html: "<h1>Hi</h1>", permanent: true });
  assert.equal(forever.isError, undefined);
  assert.match(forever.content[0]!.text, /Lasts 30 days, sign in free to keep it: https:\/\/aired\.sh\//);
  assert.ok(forever.structuredContent?.expires_at, "capped to 30 days, not permanent");

  (s.env as Record<string, unknown>).BILLING_ENABLED = "1";
  const me = await s.mcp(7);
  for (let i = 0; i < 25; i++) assert.equal((await me("publish_html", { html: `<h1>${i}</h1>` })).isError, undefined);
  const over = await me("publish_html", { html: "<h1>26</h1>" });
  assert.equal(over.isError, true);
  assert.match(over.content[0]!.text, /keeps 25 pages that never expire[\s\S]*with an expiry instead[\s\S]*\(live_pages\)\.\nA person needs to open this link to upgrade: https:\/\/aired\.sh\/go\/pro\?from=live_pages/);
  assert.equal((await me("publish_html", { html: "<h1>26</h1>", ttl_seconds: 86400 })).isError, undefined);
});

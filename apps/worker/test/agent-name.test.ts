import { setupApi } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { agentName } = await import("../src/lib/agent-name.ts");
const n = (userAgent: string | undefined, header?: string) => agentName({ header, userAgent });

test("a tool that names itself is believed, without its version", () => {
  assert.equal(n("curl/8.4.0", "Claude Code"), "claude-code");
  assert.equal(n(undefined, "chatgpt/5.2"), "chatgpt");
  assert.equal(n(undefined, " Grok-Bot "), "grok-bot");
  for (const bad of ["", "jane@example.com", "<script>", "a".repeat(41), "日本", "15551234567", "sk-live-abcdef0123456789", "jane.doe"]) assert.equal(n("curl/8.4.0", bad), "curl", bad);
});

test("otherwise the user agent says, as a name only", () => {
  assert.equal(n("claude-cli/2.1.345 (external, cli)"), "claude-code");
  assert.equal(n("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)"), "claude");
  assert.equal(n("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot"), "chatgpt");
  assert.equal(n("openai-mcp/1.0.0"), "chatgpt");
  assert.equal(n("codex_cli_rs/0.50"), "codex");
  assert.equal(n("Cursor/2.0"), "cursor");
  assert.equal(n("python-requests/2.32"), "python");
  assert.equal(n("Python-urllib/3.12"), "python");
  assert.equal(n("node"), "node");
  assert.equal(n("axios/1.7"), "node");
  assert.equal(n("Go-http-client/2.0"), "go");
  assert.equal(n("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) AppleWebKit/605.1.15 Safari/605.1.15"), "browser");
  assert.equal(n("SomethingElse/1"), null);
  assert.equal(n(undefined), null);
});

test("a published page keeps the tool's name; a page from aired's own form or CLI has none unless told", async () => {
  const s = setupApi();
  const html = "<!doctype html><title>Hi</title><p>Hello there, this is a page.</p>";
  const agentOf = async (headers: Record<string, string>) => {
    const res = await s.post("/api/publish", { html }, headers);
    assert.equal(res.status, 200);
    const { id } = (await res.json()) as { id: string };
    await new Promise((r) => setTimeout(r, 20));
    return (s.raw.prepare("SELECT agent FROM pages WHERE id = ?").get(id) as { agent: string | null }).agent;
  };
  assert.equal(await agentOf({ "User-Agent": "curl/8.4.0", "X-Aired-Agent": "chatgpt" }), "chatgpt");
  assert.equal(await agentOf({ "User-Agent": "python-requests/2.32" }), "python");
  assert.equal(await agentOf({ "User-Agent": "aired/1.20.0 (darwin; node 22)" }), null);
  assert.equal(await agentOf({ "User-Agent": "aired/1.20.0 (darwin; node 22)", "X-Aired-Agent": "claude-code" }), "claude-code");
  assert.equal(await agentOf({ "User-Agent": "Mozilla/5.0 (Windows NT 10.0)", Origin: "https://aired.sh", "X-Aired-Request": "1", "X-Aired-Source": "home" }), null);
});

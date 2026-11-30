import { test } from "node:test";
import assert from "node:assert/strict";
import { osFamily, publishOrigin, publishPoint, publishSourceQuery, sizeBucket } from "../src/lib/publish-source.ts";

const site = "https://aired.sh";
const o = (userAgent: string | undefined, extra: Partial<Parameters<typeof publishOrigin>[0]> = {}) =>
  publishOrigin({ userAgent, via: null, sourceHeader: undefined, origin: undefined, site, ...extra });

const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15";
const CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

test("OS family from browsers, the CLI and the stdio MCP", () => {
  assert.equal(osFamily(SAFARI_MAC), "mac");
  assert.equal(osFamily(CHROME_WIN), "windows");
  assert.equal(osFamily(IPHONE), "ios");
  assert.equal(osFamily(ANDROID), "android");
  assert.equal(osFamily(LINUX), "linux");
  assert.equal(osFamily("aired/1.14.0 (darwin; node 22)"), "mac");
  assert.equal(osFamily("aired/1.14.0 (win32; node 22)"), "windows");
  assert.equal(osFamily("aired/1.14.0 (linux; node 24)"), "linux");
  assert.equal(osFamily("aired-mcp/1.14.0 (darwin)"), "mac");
  assert.equal(osFamily("aired/1.13.0"), "other");
  assert.equal(osFamily("curl/8.4.0"), "other");
  assert.equal(osFamily(""), "other");
});

test("source: CLI, stdio MCP, hosted MCP by OAuth or key, plain HTTP", () => {
  assert.deepEqual(o("aired/1.14.0 (darwin; node 22)"), { source: "cli", os: "mac", guide: "" });
  assert.deepEqual(o("aired/1.13.0"), { source: "cli", os: "other", guide: "" });
  assert.deepEqual(o("aired-mcp/1.14.0 (win32)"), { source: "mcp-stdio", os: "windows", guide: "" });
  assert.equal(o("aired-mcp", { via: "oauth" }).source, "connector");
  assert.equal(o("aired-mcp", { via: "key" }).source, "mcp-remote");
  assert.equal(o("aired-mcp").source, "mcp-remote");
  assert.deepEqual(o("aired-raycast/1.0.0 (darwin)"), { source: "raycast", os: "mac", guide: "" });
  assert.equal(o("curl/8.4.0").source, "http");
  assert.equal(o(undefined).source, "http");
});

test("X-Aired-Source counts only from aired.sh itself", () => {
  assert.deepEqual(o(SAFARI_MAC, { origin: site, sourceHeader: "viewer" }), { source: "viewer", os: "mac", guide: "" });
  assert.equal(o(CHROME_WIN, { origin: "https://aired.sh/", sourceHeader: "Home" }).source, "home");
  assert.deepEqual(o(CHROME_WIN, { origin: site, sourceHeader: "guide:netlify-drop-alternative" }), { source: "guide", os: "windows", guide: "netlify-drop-alternative" });
  assert.deepEqual(o(CHROME_WIN, { origin: site, sourceHeader: "guide:<bad slug>" }), { source: "web", os: "windows", guide: "" });
  assert.equal(o(SAFARI_MAC, { origin: site }).source, "web");
  assert.equal(o(SAFARI_MAC, { origin: site, sourceHeader: "admin" }).source, "web");
  // From anywhere else the header is ignored.
  assert.equal(o(SAFARI_MAC, { origin: "https://evil.example", sourceHeader: "viewer" }).source, "http");
  assert.equal(o("curl/8.4.0", { sourceHeader: "viewer" }).source, "http");
  // The CLI can't be dressed up as the viewer either.
  assert.equal(o("aired/1.14.0 (linux; node 22)", { origin: site, sourceHeader: "viewer" }).source, "cli");
});

test("the Analytics Engine point and the totals query", () => {
  const p = publishPoint({ source: "guide", os: "mac", guide: "html-to-url" }, "create", 12_345, false, Date.parse("2026-12-03T10:00:00Z"));
  assert.deepEqual(p, { indexes: ["guide"], blobs: ["guide", "mac", "create", "<50k", "no", "2026-12-03", "html-to-url"], doubles: [1] });
  assert.equal(sizeBucket(0), "<10k");
  assert.equal(sizeBucket(1_000_000), "1m+");
  assert.match(publishSourceQuery(14), /FROM aired_publishes WHERE timestamp > NOW\(\) - INTERVAL '14' DAY/);
  assert.throws(() => publishSourceQuery(0));
  assert.throws(() => publishSourceQuery(91));
});

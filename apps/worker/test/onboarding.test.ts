import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const web = { "X-Test-User": "42", "X-Test-Via": "cookie", "X-Aired-Request": "1" };

test("GET /api/me says the question was never answered, then the saved answer", async () => {
  const s = setupApi();
  let me = (await (await s.call("/api/me", { headers: web })).json()) as Record<string, unknown>;
  assert.equal(me.onboarding, null);

  const res = await s.post("/api/me/onboarding", { choice: "agent" }, web, "PUT");
  assert.equal(res.status, 200);
  const saved = (await res.json()) as { onboarding: { choice: string; at: number } };
  assert.equal(saved.onboarding.choice, "agent");
  assert.ok(saved.onboarding.at > 0);

  me = (await (await s.call("/api/me", { headers: web })).json()) as Record<string, unknown>;
  assert.deepEqual(me.onboarding, saved.onboarding);
});

test("an account with no users row yet gets one, and a later answer replaces the first", async () => {
  const s = setupApi();
  assert.equal(s.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 42").get()!.n, 0);
  await s.post("/api/me/onboarding", { choice: "chat" }, web, "PUT");
  await s.post("/api/me/onboarding", { choice: "paste" }, web, "PUT");
  const row = s.raw.prepare("SELECT login, onboarding FROM users WHERE id = 42").get() as { login: string; onboarding: string };
  assert.deepEqual({ ...row }, { login: "u42", onboarding: "paste" });
});

test("a choice that isn't one of the four is invalid_input", async () => {
  const s = setupApi();
  for (const body of [{ choice: "email" }, {}, { choice: 1 }]) {
    const res = await s.post("/api/me/onboarding", body, web, "PUT");
    assert.equal(res.status, 400);
    const err = await errorOf(res);
    assert.equal(err.code, "invalid_input");
    assert.equal(err.field, "choice");
  }
  const bad = await s.post("/api/me/onboarding", "{", web, "PUT");
  assert.equal((await errorOf(bad)).code, "invalid_json");
});

test("only the website's session may answer it", async () => {
  const s = setupApi();
  assert.equal((await s.post("/api/me/onboarding", { choice: "chat" }, { "X-Test-User": "42" }, "PUT")).status, 403);
  assert.equal((await s.post("/api/me/onboarding", { choice: "chat" }, {}, "PUT")).status, 401);
});

test("a D1 outage leaves onboarding out of /api/me instead of asking everyone again", async () => {
  const s = setupApi();
  s.d1.fail(/onboarding/);
  const res = await s.call("/api/me", { headers: web });
  assert.equal(res.status, 200);
  assert.equal("onboarding" in ((await res.json()) as object), false);
  const put = await s.post("/api/me/onboarding", { choice: "chat" }, web, "PUT");
  assert.equal(put.status, 503);
  assert.equal((await errorOf(put)).code, "unavailable");
});

test("setup.txt is the prompt docs, /connect and the dashboard show", () => {
  const web = (f: string) => readFileSync(new URL(`../../web/${f}`, import.meta.url), "utf8");
  const prompt = web("setup.txt").trim();
  const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  for (const page of ["docs.html", "connect.html"]) {
    const blocks = [...web(page).matchAll(/<pre class="setup-prompt"[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => unescape(m[1]!).trim());
    assert.ok(blocks.includes(prompt), `${page} shows an old copy of setup.txt`);
  }
  // Every command in it is one the CLI and the skills CLI really have.
  for (const cmd of ["npx -y skills add progrmoiz/aired -g -a", "npx -y aired@latest login --device", "npx -y aired@latest whoami", "npx -y aired@latest hello.html --ttl 24h"]) {
    assert.ok(prompt.includes(cmd), `setup.txt lost ${cmd}`);
  }
  const dash = readFileSync(new URL("../../dashboard/src/components/onboarding.tsx", import.meta.url), "utf8");
  assert.match(dash, /fetch\('\/setup\.txt'/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./helpers/d1.ts";
import { readFileSync } from "node:fs";
import { isAllowedReturn } from "../src/lib/return-path.ts";
import { saveSignupVia, signupVia } from "../src/lib/signup-via.ts";

test("what a sign-in was for says which way in a new account used", () => {
  assert.equal(signupVia({ port: 4000 }), "terminal");
  assert.equal(signupVia({ return: "/device?code=ABCD-EFGH" }), "terminal");
  assert.equal(signupVia({ return: "/device" }), "terminal");
  assert.equal(signupVia({ return: "/claim" }), "keep_page");
  // What app.js puts on "sign in free to keep it" must survive the sign-in's own check.
  const kept = decodeURIComponent(/return=" \+ encodeURIComponent\("([^"]+)"\)/.exec(readFileSync(new URL("../../web/app.js", import.meta.url), "utf8"))![1]!);
  assert.equal(isAllowedReturn(kept), true);
  assert.equal(signupVia({ return: kept }), "keep_page");
  assert.equal(signupVia({ return: "/authorize?client_id=x" }), "connector");
  assert.equal(signupVia({ return: "/upgrade?interval=year" }), "pro");
  assert.equal(isAllowedReturn("/pricing"), true, "the Founding Pro button comes back to pricing");
  assert.equal(signupVia({ return: "/pricing" }), "pro");
  assert.equal(signupVia({ return: "/p/abc" }), "shared_page");
  assert.equal(signupVia({ return: "/ds/abcdefgh" }), "shared_page");
  assert.equal(signupVia({ return: "/dashboard?template=report" }), "template");
  assert.equal(signupVia({ return: "/dashboard" }), "site");
  assert.equal(signupVia({}), "site");
});

test("it's saved once, and a failure never stops a sign-up", async () => {
  const { db, raw } = fakeD1();
  raw.exec("INSERT INTO users (id, login, created_at) VALUES (5, 'kim', '2026-12-17')");
  const via = () => (raw.prepare("SELECT signup_via FROM users WHERE id = 5").get() as { signup_via: string | null }).signup_via;
  await saveSignupVia(db, 5, "keep_page");
  await saveSignupVia(db, 5, "site");
  assert.equal(via(), "keep_page");
  raw.exec("ALTER TABLE users DROP COLUMN signup_via");
  await saveSignupVia(db, 5, "site");
});

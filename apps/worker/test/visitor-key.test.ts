import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { hashToHex } from "@aired/core";
import { addressKey, FALLBACK_KEY, keyedHash, networkKey } from "../src/lib/visitor-key.ts";
import { keyedHash as opensKeyedHash } from "../src/lib/opens.ts";
import { visitorNetwork } from "../src/lib/pin-guess.ts";
import { fakeD1 } from "./helpers/d1.ts";
import { forgetFeedbackRateKeys, feedbackAllowed, insertFeedback, parseFeedback } from "../src/lib/feedback.ts";

const SECRET = "test-session-secret-0123456789abcdef";

test("a network key is an HMAC with the server secret, not a plain hash of the address", async () => {
  const ip = "203.0.113.7";
  const key = await networkKey(SECRET, ip);
  assert.match(key, /^[0-9a-f]{16}$/);
  // What the old code stored: anyone could find it again by hashing all 2^32 IPv4 addresses.
  assert.notEqual(key, await hashToHex(visitorNetwork(ip), 16));
  assert.notEqual(key, await hashToHex(ip, 16));
  // The same helper the open beacon uses, with its "net" purpose: one keyed hash, not two.
  assert.equal(key, await keyedHash(SECRET, "net", visitorNetwork(ip)));
  assert.equal(opensKeyedHash, keyedHash);
  // Another secret gives another key, so the key alone says nothing.
  assert.notEqual(key, await networkKey("another-secret-0123456789abcdef", ip));
  assert.notEqual(key, await networkKey(SECRET, "203.0.113.8"));
});

test("IPv6 stays grouped by /64; the exact-address key doesn't group", async () => {
  const a = await networkKey(SECRET, "2001:db8:1:2::1");
  assert.equal(a, await networkKey(SECRET, "2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(a, await networkKey(SECRET, "2001:db8:1:3::1"));
  assert.notEqual(await addressKey(SECRET, "2001:db8:1:2::1"), await addressKey(SECRET, "2001:db8:1:2::2"));
  // Purposes differ, so an address key never equals the network key of the same IPv4 address.
  assert.notEqual(await addressKey(SECRET, "203.0.113.7"), await networkKey(SECRET, "203.0.113.7"));
});

test("without a usable secret, keys use one fixed key (limits stay global, never fail open) and an error is logged once", async () => {
  const { setLogSink } = await import("../src/lib/log.ts");
  const errors: Array<Record<string, unknown>> = [];
  const prev = setLogSink({ log() {}, warn() {}, error: (e: Record<string, unknown>) => errors.push(e) } as never);
  try {
    const keys = new Set<string>();
    for (const secret of [undefined, "", "short"]) {
      const k = await networkKey(secret, "203.0.113.7");
      assert.match(k, /^[0-9a-f]{16}$/);
      keys.add(k);
    }
    // The same key whatever was missing, and the same one any isolate makes: a fixed constant, not a random one.
    assert.equal(keys.size, 1);
    assert.equal([...keys][0], await keyedHash(FALLBACK_KEY, "net", "203.0.113.7"));
    assert.equal(await addressKey(undefined, "203.0.113.7"), await keyedHash(FALLBACK_KEY, "ip", "203.0.113.7"));
    assert.equal(errors.filter((e) => e.event === "visitor_key_fallback").length, 1, "logged once, not on every request");
    // A real secret never uses it.
    assert.notEqual(await networkKey(SECRET, "203.0.113.7"), [...keys][0]);
  } finally {
    setLogSink(prev);
  }
  const src = readFileSync(new URL("../src/lib/visitor-key.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /getRandomValues/, "no per-isolate random key");
  // keyedHash itself still refuses a missing secret (the opens routes rely on that).
  await assert.rejects(keyedHash("short", "net", "x"));
});

/** Every .ts file under src. */
function sources(dir: URL): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) out.push(...sources(new URL(`${name}/`, dir)));
    else if (name.endsWith(".ts")) out.push({ path: url.pathname.split("/src/")[1] ?? name, text: readFileSync(url, "utf8") });
  }
  return out;
}

test("sweep: no plain hash of a visitor's address is left anywhere in the worker", () => {
  // A hash call whose argument (up to a keyed helper, if the line has one) names the address.
  const plain = /\b(hashToHex|sha256Hex|crypto\.subtle\.digest)\((?:(?!networkKey|addressKey|keyedHash)[^;\n])*(visitorNetwork|CF-Connecting-IP|X-Forwarded-For|X-Real-IP|\bip\b)/i;
  const hits: string[] = [];
  for (const { path, text } of sources(new URL("../src/", import.meta.url))) {
    text.split("\n").forEach((line, i) => {
      if (plain.test(line)) hits.push(`${path}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
  // And every place that reads the address for a key goes through lib/visitor-key.ts.
  const keyed = /networkKey\(|addressKey\(|keyedHash\(|keyedNetwork\(/;
  for (const { path, text } of sources(new URL("../src/", import.meta.url))) {
    if (!/visitorNetwork\(/.test(text) || path === "lib/pin-guess.ts") continue;
    assert.match(text, keyed, `${path} groups addresses but never keys them`);
  }
});

test("feedback rate keys are blanked once they're past the hour they count", async () => {
  const { db } = fakeD1();
  const NOW = Date.parse("2026-11-30T12:00:00Z");
  const r = parseFeedback({ kind: "friction", message: "the old keys were plain hashes" });
  assert.ok(r.ok);
  assert.equal(await insertFeedback(db, "fb_old", r.input, { userId: null, rateKey: "ip-old" }, NOW - 2 * 3600_000), true);
  assert.equal(await insertFeedback(db, "fb_new", r.input, { userId: null, rateKey: "net:fresh" }, NOW - 60_000), true);
  assert.equal(await forgetFeedbackRateKeys(db, NOW), 1);
  const rows = await db.prepare("SELECT id, rate_key FROM agent_feedback ORDER BY id").all<{ id: string; rate_key: string }>();
  assert.deepEqual(rows.results.map((x) => ({ ...x })), [{ id: "fb_new", rate_key: "net:fresh" }, { id: "fb_old", rate_key: "" }]);
  // The live hour still counts: the fresh key is kept, and a second run changes nothing.
  assert.deepEqual(await feedbackAllowed(db, "net:fresh", NOW), { ok: true });
  assert.equal(await forgetFeedbackRateKeys(db, NOW), 0);
  // Housekeeping runs it.
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(index, /await forgetFeedbackRateKeys\(env\.DB, now\)/);
});

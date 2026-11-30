import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";

/**
 * Sign out everywhere and account deletion end the account's WorkOS
 * (AuthKit) sessions on every device, not just this browser's, so AuthKit
 * can't sign a lost device straight back in. WorkOS is a stand-in for fetch
 * that keeps sessions per device.
 */
const { sessionsValidSinceKey } = await import("../src/lib/revocation.ts");
const { WORKOS_UNREACHABLE } = await import("../src/routes/me.ts");

function fakeWorkos() {
  const sessions = new Map<string, { user: string; active: boolean }>();
  const state = { listFails: false, hang: false, signals: 0 };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.workos.com") return real(input, init);
    if (init?.signal) state.signals++;
    if (state.hang) {
      // Never answers; only the caller's timeout ends it.
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    const list = /^\/user_management\/users\/([^/]+)\/sessions$/.exec(url.pathname);
    if (list) {
      if (state.listFails) return new Response("down", { status: 503 });
      const mine = [...sessions].filter(([, s]) => s.user === decodeURIComponent(list[1]!));
      // Two pages, to check paging is followed.
      const after = url.searchParams.get("after");
      const pageItems = after === null ? mine.slice(0, 1) : mine.slice(1);
      return Response.json({
        data: pageItems.map(([id, s]) => ({ id, user_id: s.user, status: s.active ? "active" : "inactive" })),
        list_metadata: { after: after === null && mine.length > 1 ? "cursor_2" : null },
      });
    }
    if (url.pathname === "/user_management/sessions/revoke") {
      const id = JSON.parse(String(init?.body ?? "{}")).session_id as string;
      const s = sessions.get(id);
      if (s) s.active = false;
      return new Response(null, { status: 204 });
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  /** AuthKit on a device: signs in silently only while that device's session is active. */
  const silentSignIn = (sid: string) => sessions.get(sid)?.active === true;
  return { sessions, state, silentSignIn, restore: () => { globalThis.fetch = real; } };
}

function setup() {
  const s = setupApi();
  Object.assign(s.env as Record<string, unknown>, { WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test_x" });
  s.raw.exec("INSERT INTO users (id, login, email, name, created_at) VALUES (42, 'kim', 'kim@example.com', 'Kim', '2026-01-01')");
  s.raw.exec("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('workos', 'user_kim01', 42, 'kim@example.com', 1, '2026-01-01')");
  const web = (sid: string) => ({ "X-Test-User": "42", "X-Test-Via": "cookie", "X-Aired-Request": "1", Cookie: `aired_session=x; aired_workos_sid=${sid}` });
  return { ...s, web };
}

test("sign out everywhere on one device ends AuthKit on the other too, so it can't silently sign back in", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    w.sessions.set("session_laptop", { user: "user_kim01", active: true });
    w.sessions.set("session_lostphone", { user: "user_kim01", active: true });
    w.sessions.set("session_someone_else", { user: "user_lee02", active: true });
    assert.equal(w.silentSignIn("session_lostphone"), true, "before: the phone would sign straight back in");

    const res = await s.post("/api/me/sign-out-everywhere", {}, s.web("session_laptop"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true }, "nothing to warn about, and the browser stays on aired");
    assert.equal(w.silentSignIn("session_lostphone"), false, "the lost phone has to sign in again");
    assert.equal(w.silentSignIn("session_laptop"), false);
    assert.equal(w.silentSignIn("session_someone_else"), true, "other accounts are untouched");
    // aired's own sessions are retired too (every token issued before the marker).
    assert.ok(await (s.env.PAGES_KV as KVNamespace).get(sessionsValidSinceKey(42)));
  } finally {
    w.restore();
  }
});

test("WorkOS unreachable: aired's sessions still end, and the reply says WorkOS's couldn't be", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    w.state.listFails = true;
    const res = await s.post("/api/me/sign-out-everywhere", {}, s.web("session_laptop"));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; warning?: string; redirect?: string };
    assert.equal(body.ok, true);
    assert.equal(body.warning, WORKOS_UNREACHABLE);
    assert.ok(await (s.env.PAGES_KV as KVNamespace).get(sessionsValidSinceKey(42)), "aired's sessions are retired anyway");
    // This browser's AuthKit session was still ended directly (the revoke endpoint answered).
    assert.equal(body.redirect, undefined);
  } finally {
    w.restore();
  }
});

test("deleting the account ends its AuthKit sessions on every device", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    w.sessions.set("session_laptop", { user: "user_kim01", active: true });
    w.sessions.set("session_lostphone", { user: "user_kim01", active: true });
    const res = await s.call("/api/me", { method: "DELETE", headers: s.web("session_laptop") });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { warning?: string }).warning, undefined);
    assert.equal(w.silentSignIn("session_lostphone"), false);
  } finally {
    w.restore();
  }
});

test("a hanging WorkOS can't stall signing out: each call times out, and a timeout counts as unreachable", async () => {
  const { revokeAllWorkosSessions, WORKOS_CALL_TIMEOUT_MS } = await import("../src/lib/workos.ts");
  const w = fakeWorkos();
  // A stand-in clock for AbortSignal.timeout: it records the time each call
  // asked for and fires at once, so the test checks the budget it was given
  // without waiting it out (5 s per call, real time, was slow and load-sensitive).
  const realTimeout = AbortSignal.timeout;
  const asked: number[] = [];
  AbortSignal.timeout = (ms: number) => {
    asked.push(ms);
    const c = new AbortController();
    setImmediate(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")));
    return c.signal;
  };
  try {
    w.state.hang = true;
    const env = { WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test_x" };
    const r = await revokeAllWorkosSessions(env, ["user_kim01", "user_kim02"], 300);
    assert.equal(r.ok, false);
    assert.ok(asked.length > 0, "every WorkOS call carries a timeout");
    assert.ok(asked.every((ms) => ms >= 1 && ms <= 300), `each call's timeout fits the 300 ms budget (${asked.join(", ")})`);
    assert.equal(w.state.signals, asked.length, "every call sent got its timeout's signal");

    // Through the route: the reply comes back with the warning, and aired's sessions are ended.
    asked.length = 0;
    const s = setup();
    const res = await s.post("/api/me/sign-out-everywhere", {}, s.web("session_laptop"));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { warning?: string }).warning, WORKOS_UNREACHABLE);
    assert.ok(asked.length > 0 && asked.every((ms) => ms >= 1 && ms <= WORKOS_CALL_TIMEOUT_MS), `each call gives up within ${WORKOS_CALL_TIMEOUT_MS} ms (${asked.join(", ")})`);
    assert.ok(await (s.env.PAGES_KV as KVNamespace).get(sessionsValidSinceKey(42)));
  } finally {
    AbortSignal.timeout = realTimeout;
    w.restore();
  }
});

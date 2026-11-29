/**
 * The Worker's side of PageRoom (lib/page-room.ts): push a change to a
 * page's open tabs, or hand a checked WebSocket upgrade to its room.
 * Pushes are best effort: an error is logged and swallowed, because the
 * write they follow already counted and tabs catch up on reconnect or
 * their next poll.
 */

import type { PushMessage } from "./page-room.ts";

export type RoomEnv = { PAGE_ROOM?: DurableObjectNamespace };

/** The subprotocol a tab asks for, the token riding beside it; the 101 answers with it. */
export const WS_PROTOCOL = "aired.v1";

function stub(env: RoomEnv, pageId: string): DurableObjectStub | null {
  if (!env.PAGE_ROOM) return null;
  return env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));
}

/** Send one change to the page's room. Never throws. */
export async function pushToRoom(env: RoomEnv, pageId: string, msg: PushMessage): Promise<void> {
  const room = stub(env, pageId);
  if (room === null) return;
  try {
    const res = await room.fetch("https://room/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg) });
    await res.body?.cancel();
  } catch (err) {
    console.error({ event: "room_push_failed", pageId, t: msg.t, error: String(err) });
  }
}

export type RoomViewer = { sub: string | null; kind: "anonymous" | "email" | "aired" | null; name: string | null };

/** Forward a checked upgrade to the page's room, saying who the viewer is and when the socket must close. */
export async function connectRoom(env: RoomEnv, pageId: string, viewer: RoomViewer, opts: { max: number; closeAt: number; net: string }): Promise<Response> {
  const room = stub(env, pageId);
  if (room === null) return new Response("live updates aren't set up on this server", { status: 503 });
  const headers = new Headers({ Upgrade: "websocket", "x-room-max": String(opts.max), "x-room-net": opts.net });
  if (Number.isFinite(opts.closeAt)) headers.set("x-room-close-at", String(Math.floor(opts.closeAt)));
  if (viewer.sub !== null) headers.set("x-room-sub", viewer.sub);
  if (viewer.kind !== null) headers.set("x-room-kind", viewer.kind);
  if (viewer.name !== null) headers.set("x-room-name", encodeURIComponent(viewer.name));
  const res = await room.fetch("https://room/connect", { headers });
  // The room's 101 has immutable headers; the app's middleware (CORS, the
  // request id) adds its own, so hand back a copy that takes them.
  if (res.status === 101 && res.webSocket) {
    const out = new Headers(res.headers);
    out.set("Sec-WebSocket-Protocol", WS_PROTOCOL);
    return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
  }
  return res;
}

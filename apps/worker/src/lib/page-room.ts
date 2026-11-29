/**
 * PageRoom: one Durable Object per page (idFromName(page id)) that holds
 * the open tabs' WebSockets and pushes changes to them, so pages stop
 * polling: aired.db writes, aired.data updates and datasets, republish
 * reloads, and access changes. It also runs aired.room presence and
 * events, which are never stored.
 *
 * Cost: sockets are accepted with the hibernation API
 * (ctx.acceptWebSocket), so an idle room is evicted from memory and
 * billed nothing while its sockets stay open; pings are answered by
 * setWebSocketAutoResponse without waking it. Everything a socket needs to
 * be remembered across hibernation is in its attachment.
 *
 * The Worker (routes/page-db.ts /c/:id/ws) checks the token, the page and
 * its gate before it forwards the upgrade here, and says who the viewer
 * is in headers; a socket never authenticates itself, and nothing a page
 * sends can change who it is. The room trusts only its own Worker: it has
 * no public route.
 *
 * Internal requests (from the Worker only):
 *   GET  /connect  Upgrade: websocket, x-room-sub/kind/name/max
 *   POST /push     { t, ... } to the sockets it's for (lib/room-push.ts)
 *
 * Messages to a tab (JSON):
 *   { t: "hello", peer }                 after connecting
 *   { t: "db", c, op: "put"|"del", id, row?, v }  a row changed in a collection it watches
 *   { t: "data", v } / { t: "dataset", name, v }   live data changed; the tab fetches it
 *   { t: "reload", etag }                the page was republished
 *   { t: "resync" }                      rules changed or rows were cleared: refetch what it watches
 *   { t: "peers", peers: [...] }         who is here (aired.room.onPeers)
 *   { t: "emit", e, d, from }            another tab's aired.room.emit
 * Messages from a tab:
 *   { t: "sub", c: [collections] }       collections it watches (onSnapshot)
 *   { t: "join" }                        it uses aired.room
 *   { t: "presence", state }             its presence (aired.room.presence)
 *   { t: "emit", e, d }                  an event for the other tabs
 * "ping" is answered "pong" without waking the room.
 *
 * Close codes: 4001 access changed (reload to continue), 4008 too many
 * messages, 4013 room full (sent before accepting: the upgrade answers 429).
 */

import { EMIT_MAX_BYTES, PRESENCE_MAX_BYTES, ROOM_MESSAGES_PER_WINDOW, ROOM_MESSAGE_WINDOW_MS } from "./db-limits.ts";

export type Attachment = {
  /** The viewer's per-page id, or null for a tab with only a watch token. */
  sub: string | null;
  kind: "anonymous" | "email" | "aired" | null;
  /** Shown to other tabs only for an aired viewer who chose "save as you". */
  name: string | null;
  /** This tab, random: tells two tabs of the same viewer apart. */
  peer: string;
  subs: string[];
  room: boolean;
  presence: unknown;
};

export type PushMessage =
  | { t: "db"; c: string; op: "put" | "del"; id: string; row?: unknown; v: number; audience: "all" | "author"; author: string }
  | { t: "data"; v: number }
  | { t: "dataset"; name: string; v: number }
  | { t: "reload"; etag: string }
  | { t: "resync" }
  | { t: "gate" };

type RoomState = Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets"> & {
  setWebSocketAutoResponse?: DurableObjectState["setWebSocketAutoResponse"];
};

/** Bounds on what a tab tells the room. */
const SUBS_MAX = 20;
const COLLECTION = /^(?:me\/)?[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const EVENT = /^[A-Za-z0-9_.:-]{1,64}$/;
const SUB = /^[A-Za-z0-9_-]{22}$/;

const enc = new TextEncoder();
const bytes = (v: unknown): number => {
  try {
    return enc.encode(JSON.stringify(v) ?? "").byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

function randomPeer(): string {
  const b = crypto.getRandomValues(new Uint8Array(9));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
}

function attachment(ws: WebSocket): Attachment | null {
  try {
    return (ws.deserializeAttachment() as Attachment | null) ?? null;
  } catch {
    return null;
  }
}

function send(ws: WebSocket, msg: unknown): boolean {
  try {
    ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

export class PageRoom {
  private ctx: RoomState;
  /** Messages per tab in the current window; lost on hibernation, which only makes it kinder. */
  private counts = new Map<string, { n: number; start: number }>();

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx as RoomState;
    try {
      if (typeof WebSocketRequestResponsePair !== "undefined") this.ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair("ping", "pong"));
    } catch {
      // Not in this runtime (tests): pings then wake the room, which answers them below.
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/connect") return this.connect(req);
    if (url.pathname === "/push" && req.method === "POST") {
      let msg: PushMessage;
      try {
        msg = (await req.json()) as PushMessage;
      } catch {
        return new Response("bad push", { status: 400 });
      }
      return Response.json({ sent: this.push(msg) });
    }
    return new Response("not found", { status: 404 });
  }

  /** Open tabs now. */
  sockets(): WebSocket[] {
    return this.ctx.getWebSockets();
  }

  connect(req: Request): Response {
    if ((req.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") return new Response("expected a websocket", { status: 426 });
    const max = Number(req.headers.get("x-room-max") ?? "0");
    if (!Number.isFinite(max) || max <= 0 || this.sockets().length >= max) return new Response("room full", { status: 429 });
    const subRaw = req.headers.get("x-room-sub");
    const sub = subRaw !== null && SUB.test(subRaw) ? subRaw : null;
    const kindRaw = req.headers.get("x-room-kind");
    const kind = kindRaw === "anonymous" || kindRaw === "email" || kindRaw === "aired" ? kindRaw : null;
    const nameRaw = req.headers.get("x-room-name");
    const name = kind === "aired" && nameRaw ? decodeURIComponent(nameRaw).slice(0, 80) : null;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.accept(server, { sub, kind, name });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Take a socket into the room as this viewer (or as a watch-only tab, sub null). */
  accept(server: WebSocket, who: Pick<Attachment, "sub" | "kind" | "name">): Attachment {
    this.ctx.acceptWebSocket(server, who.sub !== null ? [`s:${who.sub}`] : []);
    const att: Attachment = { ...who, peer: randomPeer(), subs: [], room: false, presence: null };
    server.serializeAttachment(att);
    send(server, { t: "hello", peer: att.peer });
    return att;
  }

  /** Send a change to the tabs it's for. Returns how many got it. */
  push(msg: PushMessage): number {
    let sent = 0;
    if (msg.t === "gate") {
      for (const ws of this.sockets()) {
        try {
          ws.close(4001, "access changed");
        } catch {
          // already closing
        }
        sent++;
      }
      return sent;
    }
    if (msg.t === "db") {
      const { audience, author, ...out } = msg;
      const targets = audience === "author" ? this.ctx.getWebSockets(`s:${author}`) : this.sockets();
      const text = JSON.stringify(out);
      for (const ws of targets) {
        const att = attachment(ws);
        if (att === null || att.sub === null || !att.subs.includes(msg.c)) continue;
        if (audience === "author" && att.sub !== author) continue;
        if (send(ws, text)) sent++;
      }
      return sent;
    }
    const text = JSON.stringify(msg);
    for (const ws of this.sockets()) if (send(ws, text)) sent++;
    return sent;
  }

  private allowed(att: Attachment): boolean {
    const now = Date.now();
    const c = this.counts.get(att.peer);
    if (c === undefined || now - c.start >= ROOM_MESSAGE_WINDOW_MS) {
      this.counts.set(att.peer, { n: 1, start: now });
      return true;
    }
    c.n++;
    return c.n <= ROOM_MESSAGES_PER_WINDOW;
  }

  /** Who is in the room (tabs that joined), as other tabs see them. */
  peers(except?: WebSocket): Array<{ peer: string; id: string | null; kind: string | null; name: string | null; state: unknown }> {
    const out = [];
    for (const ws of this.sockets()) {
      if (ws === except) continue;
      const att = attachment(ws);
      if (att === null || !att.room) continue;
      out.push({ peer: att.peer, id: att.sub, kind: att.kind, name: att.name, state: att.presence });
    }
    return out;
  }

  private broadcastPeers(except?: WebSocket): void {
    const text = JSON.stringify({ t: "peers", peers: this.peers(except) });
    for (const ws of this.sockets()) {
      if (ws === except) continue;
      const att = attachment(ws);
      if (att?.room) send(ws, text);
    }
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    if (typeof data !== "string") return;
    if (data === "ping") {
      send(ws, "pong");
      return;
    }
    const att = attachment(ws);
    if (att === null || data.length > EMIT_MAX_BYTES + 512) return;
    if (!this.allowed(att)) {
      try {
        ws.close(4008, "too many messages");
      } catch {
        // already closing
      }
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(data);
      if (typeof v !== "object" || v === null || Array.isArray(v)) return;
      msg = v as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg.t) {
      case "sub": {
        if (att.sub === null || !Array.isArray(msg.c)) return;
        att.subs = [...new Set(msg.c.filter((x): x is string => typeof x === "string" && COLLECTION.test(x)))].slice(0, SUBS_MAX);
        ws.serializeAttachment(att);
        return;
      }
      case "join": {
        if (!att.room) {
          att.room = true;
          ws.serializeAttachment(att);
        }
        this.broadcastPeers();
        return;
      }
      case "presence": {
        if (bytes(msg.state) > PRESENCE_MAX_BYTES) {
          send(ws, { t: "error", code: "too_large", error: `Presence can be at most ${PRESENCE_MAX_BYTES} bytes of JSON.` });
          return;
        }
        att.room = true;
        att.presence = msg.state ?? null;
        ws.serializeAttachment(att);
        this.broadcastPeers();
        return;
      }
      case "emit": {
        if (typeof msg.e !== "string" || !EVENT.test(msg.e)) return;
        if (bytes(msg.d) > EMIT_MAX_BYTES) {
          send(ws, { t: "error", code: "too_large", error: `An event can carry at most ${EMIT_MAX_BYTES} bytes of JSON.` });
          return;
        }
        const text = JSON.stringify({ t: "emit", e: msg.e, d: msg.d ?? null, from: { peer: att.peer, id: att.sub, kind: att.kind, name: att.name } });
        for (const other of this.sockets()) {
          if (other === ws) continue;
          if (attachment(other)?.room) send(other, text);
        }
        return;
      }
      default:
        return;
    }
  }

  webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): void {
    const att = attachment(ws);
    if (att !== null) this.counts.delete(att.peer);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      // already closed
    }
    if (att?.room) this.broadcastPeers(ws);
  }

  webSocketError(ws: WebSocket, _err: unknown): void {
    this.webSocketClose(ws, 1011, "error", false);
  }
}

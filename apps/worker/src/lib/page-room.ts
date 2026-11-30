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
 * be remembered across hibernation is in its attachment. Presence goes out
 * as one small change per update ({ t: "peer" }), not the whole list to
 * everyone, so a busy room costs O(N) per change rather than O(N²).
 *
 * The Worker (routes/page-db.ts /c/:id/ws) checks the token, the page (D1)
 * and its gate before it forwards the upgrade here, and says who the
 * viewer is, their network and when the socket must close (the token's or
 * the page's expiry) in headers; a socket never authenticates itself, and
 * nothing a page sends can change who it is. The room trusts only its own
 * Worker: it has no public route. An alarm closes sockets whose time is up.
 *
 * Internal requests (from the Worker only):
 *   GET  /connect  Upgrade: websocket, x-room-sub/kind/name/max/net/close-at
 *   POST /push     { t, ... } to the sockets it's for (lib/room-push.ts)
 *
 * Messages to a tab (JSON):
 *   { t: "hello", peer }                 after connecting
 *   { t: "db", c, op: "put"|"del", id, row?, v }  a row changed in a collection it watches
 *   { t: "data", v } / { t: "dataset", name, v }   live data changed; the tab fetches it
 *   { t: "reload", etag }                the page was republished
 *   { t: "resync" }                      rules changed or rows were cleared: refetch what it watches
 *   { t: "peers", peers: [...] }         everyone here, once, when a tab joins (aired.room.onPeers)
 *   { t: "peer", peer: {...} }           one tab joined or changed its presence
 *   { t: "peer_left", peer }             one tab left
 *   { t: "emit", e, d, from }            another tab's aired.room.emit
 * Messages from a tab:
 *   { t: "sub", c: [collections] }       collections it watches (onSnapshot)
 *   { t: "join" }                        it uses aired.room
 *   { t: "presence", state }             its presence (aired.room.presence)
 *   { t: "emit", e, d }                  an event for the other tabs
 * "ping" is answered "pong" without waking the room. Tabs with only a watch
 * token (no viewer, e.g. pages without the data runtime or an owner) get
 * pushes but no room: join, presence and emit are ignored for them.
 *
 * Close codes: 4001 access changed or time up (reload to continue), 4002
 * check again (reconnect: the Worker re-checks the page), 4008 too many
 * messages. A full room, or a viewer or network over its share, answers
 * the upgrade 429 before accepting.
 */

import {
  EMIT_MAX_BYTES,
  PRESENCE_MAX_BYTES,
  ROOM_MESSAGES_PER_WINDOW,
  ROOM_MESSAGE_WINDOW_MS,
  ROOM_SOCKETS_PER_NETWORK,
  ROOM_SOCKETS_PER_VIEWER,
} from "./db-limits.ts";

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
  /** Unix ms when the socket must close (its token's or the page's expiry); null: never. */
  closeAt: number | null;
  /** The viewer's network, hashed: for the per-network socket cap. */
  net: string | null;
};

export type PushMessage =
  | { t: "db"; c: string; op: "put" | "del"; id: string; row?: unknown; v: number; audience: "all" | "author"; author: string }
  | { t: "data"; v: number }
  | { t: "dataset"; name: string; v: number }
  /** A per-viewer source's rows changed for one viewer (lib/viewer-sources.ts): a signal to that viewer's tabs only, never rows. */
  | { t: "vsource"; name: string; v: number; viewer: string }
  | { t: "reload"; etag: string }
  | { t: "resync" }
  | { t: "recheck" }
  | { t: "gate" };

type RoomState = Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets"> & {
  setWebSocketAutoResponse?: DurableObjectState["setWebSocketAutoResponse"];
  storage?: Pick<DurableObjectStorage, "getAlarm" | "setAlarm" | "deleteAlarm">;
};

/** Bounds on what a tab tells the room. */
const SUBS_MAX = 20;
const COLLECTION = /^(?:me\/)?[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const EVENT = /^[A-Za-z0-9_.:-]{1,64}$/;
const SUB = /^[A-Za-z0-9_-]{22}$/;
const NET = /^[a-f0-9]{1,64}$/;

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

function close(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closing
  }
}

const peerOf = (att: Attachment) => ({ peer: att.peer, id: att.sub, kind: att.kind, name: att.name, state: att.presence });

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

  /** Why this viewer can't have another socket now, or null. */
  refusal(who: { sub: string | null; net: string | null }, max: number): string | null {
    const all = this.sockets();
    if (!Number.isFinite(max) || max <= 0 || all.length >= max) return "room full";
    if (who.sub !== null && this.ctx.getWebSockets(`s:${who.sub}`).length >= ROOM_SOCKETS_PER_VIEWER) return "too many tabs for one viewer";
    if (who.net !== null && all.filter((ws) => attachment(ws)?.net === who.net).length >= ROOM_SOCKETS_PER_NETWORK) return "too many tabs from one network";
    return null;
  }

  async connect(req: Request): Promise<Response> {
    if ((req.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") return new Response("expected a websocket", { status: 426 });
    const max = Number(req.headers.get("x-room-max") ?? "0");
    const subRaw = req.headers.get("x-room-sub");
    const sub = subRaw !== null && SUB.test(subRaw) ? subRaw : null;
    const netRaw = req.headers.get("x-room-net");
    const net = netRaw !== null && NET.test(netRaw) ? netRaw : null;
    const why = this.refusal({ sub, net }, max);
    if (why !== null) return new Response(why, { status: 429 });
    const kindRaw = req.headers.get("x-room-kind");
    const kind = kindRaw === "anonymous" || kindRaw === "email" || kindRaw === "aired" ? kindRaw : null;
    const nameRaw = req.headers.get("x-room-name");
    const name = kind === "aired" && nameRaw ? decodeURIComponent(nameRaw).slice(0, 80) : null;
    const closeRaw = Number(req.headers.get("x-room-close-at") ?? "");
    const closeAt = Number.isFinite(closeRaw) && closeRaw > 0 ? closeRaw : null;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    await this.accept(server, { sub, kind, name, closeAt, net });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Take a socket into the room as this viewer (or as a watch-only tab, sub null), and set the alarm for its close. */
  async accept(server: WebSocket, who: Pick<Attachment, "sub" | "kind" | "name"> & Partial<Pick<Attachment, "closeAt" | "net">>): Promise<Attachment> {
    this.ctx.acceptWebSocket(server, who.sub !== null ? [`s:${who.sub}`] : []);
    const att: Attachment = { sub: who.sub, kind: who.kind, name: who.name, peer: randomPeer(), subs: [], room: false, presence: null, closeAt: who.closeAt ?? null, net: who.net ?? null };
    server.serializeAttachment(att);
    send(server, { t: "hello", peer: att.peer });
    if (att.closeAt !== null) await this.schedule(att.closeAt);
    return att;
  }

  /** Make sure the alarm goes off by `at`. */
  private async schedule(at: number): Promise<void> {
    const storage = this.ctx.storage;
    if (!storage) return;
    const current = await storage.getAlarm();
    if (current === null || at < current) await storage.setAlarm(at);
  }

  /** The alarm: close every socket whose time is up, and set the next alarm. */
  async alarm(now = Date.now()): Promise<number> {
    let closed = 0;
    let next = Number.POSITIVE_INFINITY;
    for (const ws of this.sockets()) {
      const att = attachment(ws);
      if (att?.closeAt == null) continue;
      if (att.closeAt <= now) {
        close(ws, 4001, "time up");
        this.left(ws, att);
        closed++;
      } else next = Math.min(next, att.closeAt);
    }
    if (Number.isFinite(next) && this.ctx.storage) await this.ctx.storage.setAlarm(next);
    return closed;
  }

  /** Send a change to the tabs it's for. Returns how many got it. */
  push(msg: PushMessage): number {
    let sent = 0;
    if (msg.t === "gate" || msg.t === "recheck") {
      // gate: access changed, reload. recheck: reconnect, and the Worker looks at the page again.
      for (const ws of this.sockets()) {
        close(ws, msg.t === "gate" ? 4001 : 4002, msg.t === "gate" ? "access changed" : "check again");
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
    if (msg.t === "vsource") {
      // Only the sockets of the viewer whose rows changed; the message doesn't say who that is.
      const { viewer, ...out } = msg;
      if (!SUB.test(viewer)) return 0;
      const text = JSON.stringify(out);
      for (const ws of this.ctx.getWebSockets(`s:${viewer}`)) {
        const att = attachment(ws);
        if (att === null || att.sub !== viewer) continue;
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
  peers(except?: WebSocket): Array<ReturnType<typeof peerOf>> {
    const out = [];
    for (const ws of this.sockets()) {
      if (ws === except) continue;
      const att = attachment(ws);
      if (att?.room) out.push(peerOf(att));
    }
    return out;
  }

  /** One message to every tab in the room but one. */
  private toRoom(msg: unknown, except?: WebSocket): void {
    const text = JSON.stringify(msg);
    for (const ws of this.sockets()) {
      if (ws === except) continue;
      if (attachment(ws)?.room) send(ws, text);
    }
  }

  /** A tab left: tell the room once. */
  private left(ws: WebSocket, att: Attachment): void {
    this.counts.delete(att.peer);
    if (att.room) this.toRoom({ t: "peer_left", peer: att.peer }, ws);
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
      close(ws, 4008, "too many messages");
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
    if (msg.t === "sub") {
      if (att.sub === null || !Array.isArray(msg.c)) return;
      att.subs = [...new Set(msg.c.filter((x): x is string => typeof x === "string" && COLLECTION.test(x)))].slice(0, SUBS_MAX);
      ws.serializeAttachment(att);
      return;
    }
    // The room is for viewers: a watch-only tab gets pushes, nothing more.
    if (att.sub === null) return;
    switch (msg.t) {
      case "join":
      case "presence": {
        if (msg.t === "presence") {
          if (bytes(msg.state) > PRESENCE_MAX_BYTES) {
            send(ws, { t: "error", code: "too_large", error: `Presence can be at most ${PRESENCE_MAX_BYTES} bytes of JSON.` });
            return;
          }
          att.presence = msg.state ?? null;
        }
        const joining = !att.room;
        att.room = true;
        ws.serializeAttachment(att);
        // The newcomer gets everyone once; everyone else gets just this tab.
        if (joining) send(ws, { t: "peers", peers: this.peers() });
        if (joining || msg.t === "presence") this.toRoom({ t: "peer", peer: peerOf(att) }, ws);
        return;
      }
      case "emit": {
        if (typeof msg.e !== "string" || !EVENT.test(msg.e)) return;
        if (bytes(msg.d) > EMIT_MAX_BYTES) {
          send(ws, { t: "error", code: "too_large", error: `An event can carry at most ${EMIT_MAX_BYTES} bytes of JSON.` });
          return;
        }
        this.toRoom({ t: "emit", e: msg.e, d: msg.d ?? null, from: { peer: att.peer, id: att.sub, kind: att.kind, name: att.name } }, ws);
        return;
      }
      default:
        return;
    }
  }

  webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): void {
    const att = attachment(ws);
    close(ws, code === 1005 || code === 1006 ? 1000 : code, "bye");
    if (att !== null) this.left(ws, att);
  }

  webSocketError(ws: WebSocket, _err: unknown): void {
    this.webSocketClose(ws, 1011, "error", false);
  }
}

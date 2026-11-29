/**
 * The live channel: one WebSocket per open tab to the page's room
 * (lib/page-room.ts, GET /c/:id/ws), shared by live reload
 * (lib/live-reload.ts) and the data runtime (lib/collect-runtime.ts:
 * aired.db, aired.room, aired.data). It goes in first of aired's scripts;
 * the others take it from window.__airedCh before any page script runs,
 * and live reload, the last of them, removes that name.
 *
 * Push, not polling: while the socket is open, the others stop polling.
 * When it can't open (no WebSocket, a proxy that blocks it, a room that's
 * full) or keeps dropping, they poll as before. It reconnects with backoff
 * (1 s doubling to 30 s), gives up for good after 5 failures in a row that
 * never opened, or when the room closes it for an access change or its
 * time is up (4001), reconnects at once when asked to check again (4002),
 * and lets go of the socket after a tab has been hidden 5 minutes
 * (reconnecting when it shows again), so background tabs don't hold a
 * room's places. A "ping" every 25 s keeps proxies from dropping it; the
 * room answers without waking (hibernation).
 *
 * The token is the db token when the page has the data runtime (so the
 * room knows the viewer), else the page's watch token (reload and data
 * signals only). It travels as the second WebSocket subprotocol
 * (Sec-WebSocket-Protocol: aired.v1, <token>), never in the URL, so no
 * request log holds it; the room answers with aired.v1.
 *
 * Its API, for aired's own scripts:
 *   ch.on(type, fn)   messages by type, and "state" with "open" | "closed" | "off"
 *   ch.send(msg)      true if sent now (it isn't queued)
 *   ch.open()         true while the socket is open
 */

import { scriptJson } from "./collect-runtime.ts";
import { VIEWER_TOKEN_SECONDS } from "./collect-limits.ts";
import { mintWatchToken, pageGate, usableSecret } from "./collect-token.ts";

export type ChannelConfig = { url: string; token: string };

export function channelScript(cfg: ChannelConfig): string {
  return `<script>(function(){
var W=${scriptJson(cfg)},d=document,WS=window.WebSocket,h={},ws=null,up=false,off=false,fails=0,rt=0,pt=0,ht=0;
function fire(t,m){var l=h[t];if(!l)return;l=l.slice();for(var i=0;i<l.length;i++){try{l[i](m)}catch(e){setTimeout(function(){throw e})}}}
function state(s){fire("state",s)}
function stop(){off=true;clearTimeout(rt);state("off")}
function later(){clearTimeout(rt);if(off)return;var g=Math.min(3e4,1e3*Math.pow(2,Math.min(fails,5)));rt=setTimeout(go,g)}
function go(){if(off||ws||typeof WS!=="function"||d.visibilityState==="hidden")return;var s,was=false;
try{s=new WS(W.url,["aired.v1",W.token])}catch(e){fails++;if(fails>=5)stop();else later();return}
ws=s;
s.onopen=function(){was=true;up=true;fails=0;clearInterval(pt);pt=setInterval(function(){try{s.send("ping")}catch(e){}},25e3);state("open")};
s.onmessage=function(ev){if(typeof ev.data!=="string"||ev.data==="pong")return;var m;try{m=JSON.parse(ev.data)}catch(e){return}if(m&&typeof m.t==="string")fire(m.t,m)};
s.onclose=function(ev){if(ws===s)ws=null;clearInterval(pt);var wasUp=up;up=false;if(wasUp)state("closed");
if(ev&&(ev.code===4001||ev.code===4008)){stop();return}
if(ev&&ev.code===4002){fails=0;clearTimeout(rt);rt=setTimeout(go,200+Math.random()*800);return}
if(!was){fails++;if(fails>=5){stop();return}}else fails=1;later()};
s.onerror=function(){}}
d.addEventListener("visibilitychange",function(){if(d.visibilityState==="hidden"){clearTimeout(ht);ht=setTimeout(function(){if(ws){var s=ws;ws=null;try{s.close(1000,"hidden")}catch(e){}}},3e5)}
else{clearTimeout(ht);if(!ws&&!off){fails=0;go()}}});
var ch={on:function(t,fn){(h[t]||(h[t]=[])).push(fn);return function(){h[t]=(h[t]||[]).filter(function(f){return f!==fn})}},
send:function(m){if(!ws||!up)return false;try{ws.send(JSON.stringify(m));return true}catch(e){return false}},
open:function(){return up},off:function(){return off}};
try{Object.defineProperty(window,"__airedCh",{value:Object.freeze(ch),configurable:true,enumerable:false,writable:false})}catch(e){}
if(typeof WS!=="function")off=true;else go();
})();</script>`;
}

/**
 * The channel script for a page being served, or "" when live reload is
 * off for it (no secret, no etag). `dbToken` when the page has the data
 * runtime; otherwise a watch token is minted (reload and data signals only).
 */
export async function liveChannelFor(opts: {
  secret: string;
  origin: string;
  id: string;
  gate: string | null;
  etag: string | null | undefined;
  dbToken: string | null;
  nowMs: number;
}): Promise<string> {
  if (!usableSecret(opts.secret) || typeof opts.etag !== "string" || opts.etag === "" || opts.etag.length > 100) return "";
  let token = opts.dbToken;
  if (token === null) {
    const gate = await pageGate(opts.secret, opts.id, opts.gate);
    token = await mintWatchToken(opts.secret, opts.id, Math.floor(opts.nowMs / 1000) + VIEWER_TOKEN_SECONDS, gate);
  }
  const url = `${opts.origin.replace(/^http/, "ws")}/c/${encodeURIComponent(opts.id)}/ws`;
  return channelScript({ url, token });
}

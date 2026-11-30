/**
 * The open beacon: the small script an owned page gets so its owner can see
 * who opened it (lib/opens.ts says what counts). It waits until the page has
 * been visible for OPEN_MIN_MS in a real browser, then sends "open"; after
 * that, "ping" every minute while visible and "end" when the tab is hidden
 * or closed, each with the load's visible time so far and, for a deck, time
 * per slide (it watches the deck viewer's aired-off marks, as the slide
 * beacon does). Hidden time never counts. sendBeacon, falling back to a
 * keepalive fetch; text/plain JSON from the page's opaque origin, no
 * cookies, no preflight.
 *
 * Nothing is sent by a browser that says navigator.webdriver, has a
 * zero-size screen, or is prerendering (until it's shown). With Do Not Track
 * or Global Privacy Control the open is sent with gpc: true and nothing else
 * after it.
 *
 * Who gets it (openBeaconWanted): pages in an account, not in an embed, not
 * the owner (signed in, or sending the page's update token), not a request
 * whose user agent is a bot or unfurler, not a prefetch.
 */

import { OPEN_MIN_MS } from "./open-limits.ts";
import { isBotAgent, isPrefetch, mintOpenToken, newLoadId } from "./opens.ts";
import { pageGate, usableSecret } from "./collect-token.ts";
import { scriptJson } from "./collect-runtime.ts";

/** How long a load's open token works: a tab left open a day stops reporting. */
export const OPEN_TOKEN_SECONDS = 24 * 3600;
/** Beacons one page load sends at most. */
const MAX_PER_LOAD = 300;

type HeaderReader = { get(name: string): string | null };

export function openBeaconWanted(o: { ownerId: number | null; isOwner: boolean; embed: boolean; headers: HeaderReader }): boolean {
  if (o.ownerId === null || o.isOwner || o.embed) return false;
  if (isPrefetch(o.headers)) return false;
  return !isBotAgent(o.headers.get("User-Agent"));
}

export function openBeaconScript(cfg: { origin: string; id: string; token: string; deck: boolean }): string {
  const O = { url: `${cfg.origin}/c/${encodeURIComponent(cfg.id)}/open`, token: cfg.token, deck: cfg.deck };
  return `<script>(function(){
var O=${scriptJson(O)},d=document,n=navigator,w=window;
if(n.webdriver)return;try{if(!screen.width||!screen.height)return}catch(e){return}
var priv=n.globalPrivacyControl===true||n.doNotTrack==="1"||w.doNotTrack==="1";
var vis=0,t0=0,opened=false,sent=0,sl={},cur=0,stopped=false;
function shown(){return d.visibilityState==="visible"&&!d.prerendering}
function tick(){if(!t0)return;var t=Date.now(),dt=t-t0;t0=t;vis+=dt;if(cur)sl[cur]=(sl[cur]||0)+dt}
function go(){if(!t0&&shown())t0=Date.now()}
function halt(){tick();t0=0}
function send(p){if(sent>=${MAX_PER_LOAD}||stopped)return;sent++;var b={token:O.token,phase:p,ms:Math.round(vis)};
if(priv){b.gpc=true;if(p!=="open")return}else if(O.deck){var s={};for(var k in sl)s[k]=Math.round(sl[k]);b.slides=s}
var j=JSON.stringify(b);
try{if(n.sendBeacon&&n.sendBeacon(O.url,new Blob([j],{type:"text/plain"})))return}catch(e){}
try{fetch(O.url,{method:"POST",body:j,headers:{"Content-Type":"text/plain"},credentials:"omit",keepalive:true}).catch(function(){})}catch(e){}}
setInterval(function(){tick();if(!opened&&vis>=${OPEN_MIN_MS}){opened=true;send("open")}},500);
setInterval(function(){if(opened&&t0&&!priv){tick();send("ping")}},60000);
d.addEventListener("visibilitychange",function(){if(shown())go();else{halt();if(opened&&!priv)send("end")}});
d.addEventListener("prerenderingchange",go);
addEventListener("pagehide",function(){halt();if(opened&&!priv)send("end")});
addEventListener("pageshow",go);
function slide(){var s=d.querySelector("[data-aired-slide]:not(.aired-off)");return s?parseInt(s.getAttribute("data-aired-slide"),10)||0:0}
function watch(){var all=d.querySelectorAll("[data-aired-slide]");if(!all.length||typeof MutationObserver==="undefined")return;
var mo=new MutationObserver(function(){tick();cur=slide()});for(var i=0;i<all.length;i++)mo.observe(all[i],{attributes:true,attributeFilter:["class"]});cur=slide()}
if(O.deck){if(d.readyState==="loading")d.addEventListener("DOMContentLoaded",watch);else watch()}
go();
})();</script>`;
}

/**
 * The beacon script for a page being served, or "" when this request
 * shouldn't get one (openBeaconWanted) or there's no secret to sign with.
 * `recipient` is decided by the caller: the confirmed email of an "only
 * these people" visitor, else a live recipient link from ?r=, else "".
 */
export async function openBeaconFor(opts: {
  secret: string;
  origin: string;
  id: string;
  ownerId: number | null;
  isOwner: boolean;
  embed: boolean;
  headers: HeaderReader;
  recipient: string;
  deck: boolean;
  /** The page's gate material (lib/access-list.ts gateMaterial). */
  gate: string | null;
  nowMs: number;
}): Promise<string> {
  if (!usableSecret(opts.secret) || !openBeaconWanted(opts)) return "";
  const gate = await pageGate(opts.secret, opts.id, opts.gate);
  const token = await mintOpenToken(opts.secret, opts.id, newLoadId(), opts.recipient, Math.floor(opts.nowMs / 1000) + OPEN_TOKEN_SECONDS, gate);
  return openBeaconScript({ origin: opts.origin, id: opts.id, token, deck: opts.deck });
}

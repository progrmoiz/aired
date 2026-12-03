/**
 * The closing bar a page gets when its owner turned on a book-a-call button
 * or "Accept" (lib/closing.ts has the rules, routes/closing-viewer.ts the
 * calls): a small bar at the bottom centre (top centre on phones) with the
 * CTA link, an Accept link, and "Accepted by Dana C." once someone accepted.
 *
 * Nothing that matters is collected in the page. The page's own scripts run
 * in the same document and could patch prototypes before the bar is built,
 * so the bar holds no form: Accept is a plain link that opens a window on
 * aired's own origin (GET /p/:id/accept, lib/accept-page.ts), which checks
 * access itself and collects name, email, signature and "I agree" there.
 * No accept token is ever given to the page.
 *
 * The bar's only call is counting a CTA click. It runs only for a trusted
 * click (a person, not page script), sends the closing token from a closure
 * with a null-prototype request init (so no Object.prototype getter can read
 * it), and the token can do nothing but count a click for this page load.
 * The CTA opens in a new tab with rel="noopener noreferrer", its href set
 * only when it starts with https:// (also checked when saved and served).
 */

import { mintClosingToken, newLoadKey, shortName } from "./closing.ts";
import { CLOSING_TOKEN_SECONDS } from "./closing-limits.ts";
import { pageGate, usableSecret } from "./collect-token.ts";
import { scriptJson } from "./collect-runtime.ts";
import { closingCtaUrl, type ClosingSettings } from "@aired/core";

export type ClosingPanelConfig = {
  origin: string;
  id: string;
  /** Counts CTA clicks; null when there's no CTA. */
  token: string | null;
  cta: { label: string; url: string } | null;
  accept: { label: string; signers: number; show: boolean } | null;
  /** Who accepted so far, already shortened ("Dana C."), oldest first. Empty unless accept.show. */
  accepted: string[];
  /** How many accepted, shown or not. */
  count: number;
  /** The signed-in owner is looking: a preview, nothing counts. */
  owner: boolean;
  /** The version of the page being served (lib/closing.ts versionOf): the accept window signs this one or none. */
  version: string;
  /** The data room item link (?rk=) the page was opened with: a page locked to rooms accepts only through it. */
  roomLink?: string | null;
  /**
   * Where the page's own cookies live (lib/pages-origin.ts pageBase): the
   * accept window opens there, so it sees the PIN and lead cookies. Default: origin.
   */
  pageOrigin?: string;
};

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.r{--surface:#111113;--surface-2:#18181b;--border-strong:#34343a;--text-1:#ededef;--text-2:#a1a1a6;--primary:#ededef;--on-primary:#0a0a0b;--ring:#4dabf7;--ok:#34d399;
font:400 14px/1.5 'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:var(--text-1);-webkit-font-smoothing:antialiased;color-scheme:dark}
@media (prefers-color-scheme:light){.r{--surface:#fff;--surface-2:#f1f1f3;--border-strong:#d4d4d8;--text-1:#111113;--text-2:#52525b;--primary:#111113;--on-primary:#fff;--ring:#1971c2;--ok:#15803d;color-scheme:light}}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.bar{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:2147483645;display:flex;align-items:center;gap:6px;max-width:calc(100vw - 24px);padding:5px;border-radius:999px;border:1px solid var(--border-strong);background:var(--surface);box-shadow:0 1px 2px rgba(0,0,0,.2),0 8px 24px rgba(0,0,0,.2)}
@media (max-width:640px){.bar{top:10px;bottom:auto}}
.b{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 14px;border-radius:999px;font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px}
.b.main{background:var(--primary);color:var(--on-primary)}
.b.alt{color:var(--text-1);background:var(--surface-2)}
.b:hover{filter:brightness(1.08)}
.b svg{width:14px;height:14px;flex:none}
.done{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px;font-size:12px;color:var(--text-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px}
.done svg{width:14px;height:14px;color:var(--ok);flex:none}
`;

const CHECK = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3 3 7-7"/></svg>`;
const CAL = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/></svg>`;
const PEN = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 2.5l3 3-8 8H2.5v-3z"/></svg>`;

/** Styles in the page itself, for the shadow host: hidden in print and while a deck presents idle. */
const HOST_CSS = `<style>#__aired-closing{all:initial}html.aired-idle #__aired-closing{opacity:0;pointer-events:none}@media print{#__aired-closing{display:none!important}}</style>`;

/** The words for who accepted, or "" for nothing to show. */
export function acceptedWords(cfg: Pick<ClosingPanelConfig, "accept" | "accepted" | "count">): string {
  if (cfg.accept === null) return "";
  const full = cfg.count >= cfg.accept.signers;
  if (cfg.accepted.length > 0) return `Accepted by ${cfg.accepted.join(", ")}${cfg.accept.signers > 1 ? ` (${cfg.count} of ${cfg.accept.signers})` : ""}`;
  return full ? "Accepted" : "";
}

/** The script (after the sandbox shim, before the page's own scripts). */
export function closingPanelScript(cfg: ClosingPanelConfig): string {
  const full = cfg.accept !== null && cfg.count >= cfg.accept.signers;
  const C = {
    click: cfg.token === null ? null : `${cfg.origin}/c/${encodeURIComponent(cfg.id)}/closing/cta`,
    token: cfg.token,
    cta: cfg.cta,
    accept: cfg.accept === null || full ? null : { label: cfg.accept.label, href: `${cfg.pageOrigin ?? cfg.origin}/p/${encodeURIComponent(cfg.id)}/accept?v=${encodeURIComponent(cfg.version)}${cfg.roomLink ? `&rk=${encodeURIComponent(cfg.roomLink)}` : ""}` },
    done: acceptedWords(cfg),
    owner: cfg.owner,
    css: CSS,
    i: { check: CHECK, cal: CAL, pen: PEN },
  };
  return `${HOST_CSS}<script>(function(){
var me=document.currentScript;if(me&&me.parentNode)me.parentNode.removeChild(me);
var C=${scriptJson(C)},F=window.fetch&&window.fetch.bind(window),d=document,W=window;
var RA=W.Reflect&&Reflect.apply,JS=JSON.stringify,OC=Object.create,AS=Element.prototype.attachShadow,CE=Document.prototype.createElement,AEL=EventTarget.prototype.addEventListener;
if(!F||!RA||!AS)return;
var token=C.token,click=C.click;C.token=null;
function on(t,type,fn){RA(AEL,t,[type,fn])}
function el(t,c,x){var e=RA(CE,d,[t]);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function count(){if(!token||!click)return;var b=OC(null);b.token=token;var h=OC(null);h["Content-Type"]="text/plain";var init=OC(null);init.method="POST";init.headers=h;init.body=JS(b);init.credentials="omit";init.cache="no-store";init.keepalive=true;try{F(click,init).catch(function(){})}catch(e){}}
function build(){if(!d.body||d.getElementById("__aired-closing"))return;
var host=el("div");host.id="__aired-closing";var root=RA(AS,host,[{mode:"closed"}]);var st=el("style");st.textContent=C.css;root.appendChild(st);var r=el("div","r");root.appendChild(r);
var bar=el("div","bar");bar.setAttribute("role","group");bar.setAttribute("aria-label","Next steps");r.appendChild(bar);
if(C.done){var dn=el("span","done");dn.innerHTML=C.i.check;dn.appendChild(el("span",null,C.done));dn.title=C.done;bar.appendChild(dn)}
if(C.cta&&/^https:\\/\\//.test(C.cta.url)){var a=el("a","b "+(C.accept?"alt":"main"));a.innerHTML=C.i.cal;a.appendChild(el("span",null,C.cta.label));a.href=C.cta.url;a.target="_blank";a.rel="noopener noreferrer";a.title=C.cta.label;
on(a,"click",function(e){if(e.isTrusted&&!C.owner)count()});bar.appendChild(a)}
if(C.accept){var b=el("a","b main");b.innerHTML=C.i.pen;b.appendChild(el("span",null,C.accept.label));b.href=C.accept.href;b.target="_blank";b.rel="noopener";b.title=C.owner?"Preview: what viewers see":C.accept.label;bar.appendChild(b)}
if(!bar.childNodes.length)return;d.body.appendChild(host)}
if(d.readyState==="loading")on(d,"DOMContentLoaded",build);else build();
})();</script>`;
}

/**
 * The bar for a page being served, or "" when there's nothing to show: no
 * CTA or Accept on, no owner, an embed, or no secret. `acceptAllowed` is the
 * owner's plan (Accept is Pro). `recipient` is the open's recipient key, so
 * a CTA click is counted under the same person. The signed-in owner gets a
 * preview whose clicks never count.
 */
export async function closingPanelFor(opts: {
  secret: string;
  origin: string;
  id: string;
  ownerId: number | null;
  closing: ClosingSettings | null | undefined;
  acceptAllowed: boolean;
  embed: boolean;
  viewerId: number | null;
  gate: string | null;
  version: string;
  /** The room item link the page was opened with, if any (ClosingPanelConfig.roomLink). */
  roomLink?: string | null;
  /** Where the accept window opens (ClosingPanelConfig.pageOrigin). */
  pageOrigin?: string;
  recipient: string;
  accepted: () => Promise<Array<{ name: string; at: number }>>;
  nowMs: number;
}): Promise<string> {
  const s = opts.closing ?? null;
  if (s === null || opts.ownerId === null || opts.embed || !usableSecret(opts.secret)) return "";
  const ctaUrl = s.cta !== null ? closingCtaUrl(s.cta.url) : null;
  const cta = s.cta !== null && ctaUrl !== null ? { label: s.cta.label, url: ctaUrl } : null;
  const accept = s.accept !== null && opts.acceptAllowed ? s.accept : null;
  if (cta === null && accept === null) return "";
  const owner = opts.viewerId !== null && opts.viewerId === opts.ownerId;
  let token: string | null = null;
  if (cta !== null && !owner) {
    const gate = await pageGate(opts.secret, opts.id, opts.gate);
    token = await mintClosingToken(opts.secret, {
      pageId: opts.id, load: newLoadKey(), owner: false, expSec: Math.floor(opts.nowMs / 1000) + CLOSING_TOKEN_SECONDS, gate, version: opts.version, recipient: opts.recipient,
    });
  }
  const list = accept !== null ? await opts.accepted().catch(() => []) : [];
  return closingPanelScript({
    origin: opts.origin, id: opts.id, token, cta,
    accept: accept === null ? null : { label: accept.label, signers: accept.signers, show: accept.show },
    accepted: accept !== null && accept.show ? list.map((a) => shortName(a.name)).filter((n) => n !== "") : [],
    count: list.length, owner, version: opts.version, roomLink: opts.roomLink ?? null, ...(opts.pageOrigin !== undefined ? { pageOrigin: opts.pageOrigin } : {}),
  });
}

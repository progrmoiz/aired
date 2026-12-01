/**
 * The accept window (lib/closing.ts): a page on aired's own origin, opened
 * from the page's Accept link (GET /p/:id/accept, routes/closing-viewer.ts),
 * where the viewer types their full name, email and signature, optionally
 * draws one, ticks "I agree" and accepts. Served with the access gate's
 * nonce CSP and frame-ancestors 'none' (lib/access-page.ts gateHeaders), so
 * only this script runs and no other site can frame it: the published page,
 * whose scripts its author controls, never sees what's typed here or the
 * form token, and can't press Accept for anyone.
 *
 * Every value from the owner or a viewer is escaped; the script gets its
 * config as JSON with < escaped.
 */

import { GATE_CSS, MARK, gateHeaders, newNonce } from "./access-page.ts";
import { ACCEPT_STATEMENT, DRAWN_HEIGHT, DRAWN_POINTS_MAX, DRAWN_STROKES_MAX, DRAWN_WIDTH, PERSON_NAME_MAX, SIGNATURE_MAX } from "./closing.ts";

export { gateHeaders, newNonce };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const PEN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3l5 5L8 21H3v-5z"/></svg>`;
const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>`;

const EXTRA_CSS = `
.card{max-width:460px}
.sub{color:var(--text-2);font-size:13px;margin:0 0 18px}
.ver{color:var(--text-3);font-size:12px;margin-top:-12px;margin-bottom:18px}
label{margin-top:14px}
form label:first-of-type{margin-top:0}
input[readonly]{color:var(--text-2)}
.typed{margin-top:8px;min-height:44px;padding:4px 2px;border-bottom:1px solid var(--border-strong);font:30px/1.25 'Snell Roundhand','Brush Script MT','Segoe Script','Apple Chancery',cursive;color:var(--text-1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row{display:flex;justify-content:space-between;margin-top:8px}
.link{all:unset;cursor:pointer;font-size:12px;color:var(--text-2);text-decoration:underline;text-underline-offset:2px}
.link:hover{color:var(--text-1)}
.pad{margin-top:8px;border:1px dashed var(--border-strong);border-radius:8px;background:#fff;touch-action:none}
.pad canvas{display:block;width:100%;height:auto;cursor:crosshair}
.agree{display:flex;gap:10px;align-items:flex-start;margin:18px 0 0;font-size:13px;font-weight:400;color:var(--text-2);cursor:pointer}
.agree input{width:16px;height:16px;margin:2px 0 0;flex:none;accent-color:var(--mark)}
.shown{margin-top:10px;font-size:12px;color:var(--text-3)}
.done{text-align:center}
.done .icon{margin:0 auto 14px;color:#34d399}
.done a{color:var(--text-1)}
`;

export type AcceptPageInput = {
  id: string;
  title: string;
  label: string;
  version: string;
  /** The form token; null for the owner's preview. */
  token: string | null;
  /** On an "only these people" page: the email they confirmed, which the record uses. */
  lockedEmail: string | null;
  /** The page shows who accepted ("Dana C."). */
  show: boolean;
  nonce: string;
};

function script(cfg: { id: string; token: string | null; label: string; max: Record<string, number> }): string {
  return `(function(){
var C=${json(cfg)},d=document,$=function(s){return d.getElementById(s)};
var strokes=[],cur=null,points=0,cv=$("pad-canvas"),ctx=cv.getContext&&cv.getContext("2d"),touched=false;
function redraw(){if(!ctx)return;ctx.clearRect(0,0,C.max.w,C.max.h);ctx.lineWidth=2.2;ctx.lineCap="round";ctx.lineJoin="round";ctx.strokeStyle="#111";
strokes.forEach(function(s){ctx.beginPath();for(var i=0;i+1<s.length;i+=2){if(i===0)ctx.moveTo(s[i],s[i+1]);else ctx.lineTo(s[i],s[i+1])}if(s.length===2)ctx.lineTo(s[0]+.1,s[1]);ctx.stroke()})}
function pt(e){var r=cv.getBoundingClientRect();var x=Math.round((e.clientX-r.left)*C.max.w/r.width),y=Math.round((e.clientY-r.top)*C.max.h/r.height);return[Math.max(0,Math.min(C.max.w,x)),Math.max(0,Math.min(C.max.h,y))]}
cv.addEventListener("pointerdown",function(e){if(strokes.length>=C.max.strokes||points>=C.max.points)return;e.preventDefault();try{cv.setPointerCapture(e.pointerId)}catch(x){}var p=pt(e);cur=[p[0],p[1]];strokes.push(cur);points++;redraw()});
cv.addEventListener("pointermove",function(e){if(!cur||points>=C.max.points)return;var p=pt(e),n=cur.length;if(Math.abs(p[0]-cur[n-2])+Math.abs(p[1]-cur[n-1])<2)return;cur.push(p[0],p[1]);points++;redraw()});
["pointerup","pointercancel","pointerleave"].forEach(function(t){cv.addEventListener(t,function(){cur=null})});
$("draw").addEventListener("click",function(){var p=$("pad");p.hidden=!p.hidden;$("clear").hidden=p.hidden;this.textContent=p.hidden?"Also draw it (optional)":"Don\\u2019t draw";redraw()});
$("clear").addEventListener("click",function(){strokes=[];points=0;redraw()});
$("name").addEventListener("input",function(){if(!touched){$("sig").value=this.value;$("typed").textContent=this.value}});
$("sig").addEventListener("input",function(){touched=true;$("typed").textContent=this.value});
$("form").addEventListener("submit",async function(e){e.preventDefault();var err=$("err");err.textContent="";
if(!C.token){err.textContent="This is your page: this is what viewers see. Nothing here is recorded.";return}
var b={t:C.token,name:$("name").value.trim(),email:$("email").value.trim(),signature:$("sig").value.trim(),agree:$("agree").checked};
if(!b.name){err.textContent="Add your full name.";$("name").focus();return}if(!b.email){err.textContent="Add your email.";$("email").focus();return}
if(!b.signature){err.textContent="Type your name to sign.";$("sig").focus();return}if(!b.agree){err.textContent="Tick \\u201cI agree\\u201d to accept.";return}
if(!$("pad").hidden&&strokes.length)b.drawn=strokes.filter(function(s){return s.length>=2});
var go=$("go");go.disabled=true;go.textContent="Accepting\\u2026";
try{var r=await fetch("/p/"+encodeURIComponent(C.id)+"/accept"+location.search,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),credentials:"same-origin"});var j={};try{j=await r.json()}catch(x){}
if(r.ok){$("step-form").hidden=true;$("step-done").hidden=false;$("done-name").textContent=j.acceptance.name;var a=$("receipt");a.href=j.receipt_url;return}
err.textContent=(typeof j.error==="string"?j.error:j.error&&j.error.message)||"Could not accept. Try again."}
catch(x){err.textContent="Could not reach aired. Check your connection and try again."}
go.disabled=false;go.textContent=C.label});
})();`;
}

export function acceptPage(o: AcceptPageInput): string {
  const title = o.title.trim() || "Shared page";
  const back = `/p/${encodeURIComponent(o.id)}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${esc(o.label)} · ${esc(title)} · aired</title>
<link rel="preload" href="/fonts/inter-latin-v20.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/fonts/fonts.css">
<style>${GATE_CSS}${EXTRA_CSS}</style>
</head>
<body>
<header><a class="logo" href="/">${MARK}aired</a></header>
<main>
  <section class="card" id="step-form" aria-labelledby="h">
    <div class="icon">${PEN}</div>
    <h1 id="h">${esc(title)}</h1>
    <p class="sub">${o.token === null ? "Preview: this is what viewers see when they accept. Nothing here is recorded." : "Type your name to sign. The page's owner gets your name and email, and you both get a receipt."}</p>
    <p class="ver">Page version ${esc(o.version.slice(0, 12))}</p>
    <form id="form" novalidate>
      <label for="name">Full name</label>
      <input id="name" type="text" autocomplete="name" maxlength="${PERSON_NAME_MAX}" required autofocus>
      <label for="email">Email</label>
      <input id="email" type="email" autocomplete="email" maxlength="254" required${o.lockedEmail !== null ? ` value="${esc(o.lockedEmail)}" readonly` : ""}>
      <label for="sig">Signature (type your name)</label>
      <input id="sig" type="text" autocomplete="off" maxlength="${SIGNATURE_MAX}" required>
      <div class="typed" id="typed" aria-hidden="true"></div>
      <div class="row"><button type="button" class="link" id="draw">Also draw it (optional)</button><button type="button" class="link" id="clear" hidden>Clear</button></div>
      <div class="pad" id="pad" hidden><canvas id="pad-canvas" width="${DRAWN_WIDTH}" height="${DRAWN_HEIGHT}" aria-label="Draw your signature"></canvas></div>
      <label class="agree"><input type="checkbox" id="agree"><span>I agree. ${esc(ACCEPT_STATEMENT)}</span></label>
      ${o.show ? `<p class="shown">Your first name and last initial (like “Dana C.”) and the date will show on the page for everyone who can open it. Your email never does.</p>` : ""}
      <button type="submit" id="go">${esc(o.label)}</button>
      <p class="err" id="err" role="alert"></p>
      <p class="note">An acceptance record, not a legal e-signature: aired doesn't check who you are. It keeps your name, email, signature, the time, this page version and a keyed hash of your network address. <a href="/privacy#closing" style="color:inherit">Privacy</a></p>
    </form>
  </section>
  <section class="card done" id="step-done" hidden aria-live="polite">
    <div class="icon">${CHECK}</div>
    <h1>Accepted</h1>
    <p class="sub">Thanks, <b id="done-name"></b>. The owner has been told. Keep your receipt: it shows what you accepted and when.</p>
    <p><a id="receipt" href="#" rel="noopener">Download your receipt (PDF)</a></p>
    <p class="note">The receipt link works for 30 days. <a href="${esc(back)}" style="color:inherit">Back to the page</a></p>
  </section>
</main>
<footer>Shared with <a href="/">aired</a></footer>
<script nonce="${o.nonce}">${script({ id: o.id, token: o.token, label: o.label, max: { w: DRAWN_WIDTH, h: DRAWN_HEIGHT, strokes: DRAWN_STROKES_MAX, points: DRAWN_POINTS_MAX } })}</script>
</body>
</html>`;
}

/** A short message page on aired's origin (access needed, turned off, already accepted, gone). */
export function acceptNotice(o: { id: string; title: string; message: string; nonce: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(o.title.trim() || "Shared page")} · aired</title>
<link rel="stylesheet" href="/fonts/fonts.css">
<style>${GATE_CSS}</style>
</head>
<body>
<header><a class="logo" href="/">${MARK}aired</a></header>
<main><section class="card"><div class="icon">${PEN}</div><h1>${esc(o.title.trim() || "Shared page")}</h1><p class="lead">${esc(o.message)}</p><div class="links"><a href="/p/${encodeURIComponent(o.id)}">Open the page</a></div></section></main>
<footer>Shared with <a href="/">aired</a></footer>
</body>
</html>`;
}

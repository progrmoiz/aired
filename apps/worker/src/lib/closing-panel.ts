/**
 * The closing bar a page gets when its owner turned on a book-a-call button
 * or "Accept" (lib/closing.ts has the rules, routes/closing-viewer.ts the
 * calls): a small bar at the bottom centre (top centre on phones) with the
 * CTA link, the Accept button, and "Accepted by ..." once someone accepted.
 *
 * Like the comment panel (lib/comment-panel.ts): a script injected before
 * the page's own scripts, carrying a signed closing token; it keeps the
 * token and fetch in a closure, removes its own <script> tag, and draws in
 * a closed shadow root, so the page can't read the token, restyle the bar
 * or see what's typed. Keys and touches inside never reach the page.
 *
 * The CTA opens in a new tab with rel="noopener noreferrer"; its href is
 * set only when it starts with https:// (the server checked it when it was
 * saved and again when it was served). The signature panel asks for full
 * name, email, a typed signature (and optionally a drawn one) and "I agree";
 * after accepting, the viewer gets a link to their receipt PDF.
 */

import { ACCEPT_STATEMENT, DRAWN_HEIGHT, DRAWN_POINTS_MAX, DRAWN_STROKES_MAX, DRAWN_WIDTH, PERSON_NAME_MAX, SIGNATURE_MAX, mintClosingToken, newLoadKey } from "./closing.ts";
import { CLOSING_TOKEN_SECONDS } from "./closing-limits.ts";
import { pageGate, usableSecret } from "./collect-token.ts";
import { scriptJson } from "./collect-runtime.ts";
import { closingCtaUrl, type ClosingSettings } from "@aired/core";

export type ClosingPanelConfig = {
  origin: string;
  id: string;
  token: string;
  cta: { label: string; url: string } | null;
  accept: { label: string; signers: number; show: boolean } | null;
  /** Who accepted so far (names and times), oldest first. Shown only when accept.show. */
  accepted: Array<{ name: string; at: number }>;
  /** The signed-in owner is looking: a preview, nothing counts. */
  owner: boolean;
};

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.r{--bg:#0a0a0b;--surface:#111113;--surface-2:#18181b;--border:#222225;--border-strong:#34343a;--text-1:#ededef;--text-2:#a1a1a6;--text-3:#84848a;--primary:#ededef;--on-primary:#0a0a0b;--ring:#7c6aef;--danger:#f87171;--ok:#34d399;
--ease:cubic-bezier(.16,1,.3,1);font:400 14px/1.5 'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:var(--text-1);-webkit-font-smoothing:antialiased;color-scheme:dark}
@media (prefers-color-scheme:light){.r{--bg:#f7f7f8;--surface:#fff;--surface-2:#f1f1f3;--border:#e4e4e7;--border-strong:#d4d4d8;--text-1:#111113;--text-2:#52525b;--text-3:#6b6b73;--primary:#111113;--on-primary:#fff;--ring:#5b4bd0;--danger:#dc2626;--ok:#15803d;color-scheme:light}}
button,input{font:inherit;color:inherit}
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
.shade{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.45)}
.dlg{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(440px,calc(100vw - 24px));max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);overflow:auto;background:var(--bg);border:1px solid var(--border);border-radius:14px;box-shadow:0 24px 60px -12px rgba(0,0,0,.6);padding:20px;overscroll-behavior:contain}
.head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.head h2{margin:0;font-size:16px;font-weight:600;flex:1}
.x{all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:8px;color:var(--text-2)}
.x:hover{background:var(--surface-2);color:var(--text-1)}
.x svg{width:16px;height:16px}
.sub{margin:0 0 14px;color:var(--text-2);font-size:13px}
label{display:block;font-size:12px;font-weight:500;color:var(--text-2);margin:10px 0 4px}
input[type=text],input[type=email]{width:100%;height:38px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface);font-size:14px;outline:none}
input:focus{border-color:var(--ring)}
.typed{margin-top:8px;min-height:44px;padding:6px 10px;border-bottom:1px solid var(--border-strong);font:30px/1.2 'Snell Roundhand','Brush Script MT','Segoe Script','Apple Chancery',cursive;color:var(--text-1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.link{all:unset;cursor:pointer;font-size:12px;font-weight:500;color:var(--text-2);text-decoration:underline;text-underline-offset:2px}
.link:hover{color:var(--text-1)}
.pad{margin-top:8px;border:1px dashed var(--border-strong);border-radius:8px;background:var(--surface);touch-action:none}
.pad canvas{display:block;width:100%;height:auto;cursor:crosshair}
.row{display:flex;align-items:center;justify-content:space-between;margin-top:4px}
.agree{display:flex;gap:8px;align-items:flex-start;margin:14px 0 4px;font-size:13px;color:var(--text-2);cursor:pointer}
.agree input{margin:3px 0 0;flex:none;width:16px;height:16px;accent-color:var(--ring)}
.go{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.btn{all:unset;cursor:pointer;height:36px;padding:0 16px;border-radius:8px;background:var(--primary);color:var(--on-primary);font-size:14px;font-weight:500;display:inline-flex;align-items:center}
.btn[disabled]{opacity:.5;cursor:default}
.err{font-size:12px;color:var(--danger);margin-top:8px}
.note{font-size:11px;color:var(--text-3);margin-top:12px}
.ok{text-align:center;padding:8px 0}
.ok svg{width:36px;height:36px;color:var(--ok)}
.ok h3{margin:6px 0 4px;font-size:16px}
.ok p{margin:0 0 12px;color:var(--text-2);font-size:13px}
.ok a{color:var(--text-1);font-weight:500}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const CHECK = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3 3 7-7"/></svg>`;
const CAL = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/></svg>`;
const PEN = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 2.5l3 3-8 8H2.5v-3z"/></svg>`;
const CLOSE = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const BIG_CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>`;

/** Styles in the page itself, for the shadow host: hidden in print and while a deck presents idle. */
const HOST_CSS = `<style>#__aired-closing{all:initial}html.aired-idle #__aired-closing{opacity:0;pointer-events:none}@media print{#__aired-closing{display:none!important}}</style>`;

/** The script (after the sandbox shim, before the page's own scripts). */
export function closingPanelScript(cfg: ClosingPanelConfig): string {
  const C = {
    base: `${cfg.origin}/c/${encodeURIComponent(cfg.id)}/closing`,
    token: cfg.token,
    cta: cfg.cta,
    accept: cfg.accept,
    accepted: cfg.accept !== null && cfg.accept.show ? cfg.accepted : [],
    count: cfg.accepted.length,
    owner: cfg.owner,
    statement: ACCEPT_STATEMENT,
    css: CSS,
    i: { check: CHECK, cal: CAL, pen: PEN, close: CLOSE, big: BIG_CHECK },
    max: { name: PERSON_NAME_MAX, sig: SIGNATURE_MAX, strokes: DRAWN_STROKES_MAX, points: DRAWN_POINTS_MAX, w: DRAWN_WIDTH, h: DRAWN_HEIGHT },
  };
  return `${HOST_CSS}<script>(function(){
var me=document.currentScript;if(me&&me.parentNode)me.parentNode.removeChild(me);
var C=${scriptJson(C)},F=window.fetch&&window.fetch.bind(window),d=document,W=window;
var RA=W.Reflect&&Reflect.apply,JS=JSON.stringify,OC=Object.create,AS=Element.prototype.attachShadow,CE=Document.prototype.createElement,AEL=EventTarget.prototype.addEventListener,
RJ=W.Response&&Response.prototype.json,TR=String.prototype.trim,GD=Object.getOwnPropertyDescriptor,INV=GD(HTMLInputElement.prototype,"value"),CHK=GD(HTMLInputElement.prototype,"checked");
var INS=INV&&INV.set;INV=INV&&INV.get;CHK=CHK&&CHK.get;if(!F||!RA||!AS||!RJ||!INV||!INS||!CHK)return;
function tr(v){return RA(TR,String(v),[])}function vin(x){return RA(INV,x,[])}function chk(x){return RA(CHK,x,[])}
function on(t,type,fn,o){RA(AEL,t,o===undefined?[type,fn]:[type,fn,o])}
function el(t,c,x){var e=RA(CE,d,[t]);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function bag(){return OC(null)}
function call(op,b,keep){var o=bag();for(var k in b)o[k]=b[k];o.token=C.token;
return F(C.base+"/"+op,{method:"POST",headers:{"Content-Type":"text/plain"},body:JS(o),credentials:"omit",cache:"no-store",keepalive:!!keep})
.then(function(r){return RA(RJ,r,[]).catch(function(){return{}}).then(function(j){if(!r.ok)throw new Error(j&&j.error&&typeof j.error.message==="string"?j.error.message:j&&typeof j.error==="string"?j.error:"Something went wrong. Try again.");return j})})}
function day(ms){try{return new Date(ms).toLocaleDateString(undefined,{day:"numeric",month:"short",year:"numeric"})}catch(e){return new Date(ms).toDateString()}}
var host,root,bar,acceptBtn,doneEl,dlg,shade,form,nm,em,sg,typed,agree,err,send,pad,cv,ctx,strokes=[],cur=null,points=0,busy=false,lastFocus=null;
function drawDone(){if(!doneEl)return;var a=C.accepted,full=C.accept&&C.count>=C.accept.signers;doneEl.textContent="";
if(!a.length&&!full){doneEl.hidden=true;return}doneEl.hidden=false;doneEl.innerHTML=C.i.check;var t;
if(a.length===1&&C.accept.signers===1)t="Accepted by "+a[0].name+" on "+day(a[0].at);
else if(a.length)t="Accepted by "+a.map(function(x){return x.name}).join(", ")+(C.accept.signers>1?" ("+C.count+" of "+C.accept.signers+")":"");
else t="Accepted";doneEl.appendChild(el("span",null,t));doneEl.title=t;if(acceptBtn)acceptBtn.hidden=!!full}
function showErr(m){err.textContent=m||"";err.hidden=!m}
function redraw(){if(!ctx)return;ctx.clearRect(0,0,C.max.w,C.max.h);ctx.lineWidth=2.2;ctx.lineCap="round";ctx.lineJoin="round";ctx.strokeStyle=getComputedStyle(dlg).color||"#111";
strokes.forEach(function(s){ctx.beginPath();for(var i=0;i+1<s.length;i+=2){if(i===0)ctx.moveTo(s[i],s[i+1]);else ctx.lineTo(s[i],s[i+1])}if(s.length===2)ctx.lineTo(s[0]+.1,s[1]);ctx.stroke()})}
function pt(e){var r=cv.getBoundingClientRect();var x=Math.round((e.clientX-r.left)*C.max.w/r.width),y=Math.round((e.clientY-r.top)*C.max.h/r.height);return[Math.max(0,Math.min(C.max.w,x)),Math.max(0,Math.min(C.max.h,y))]}
function buildPad(){pad=el("div","pad");pad.hidden=true;cv=el("canvas");cv.width=C.max.w;cv.height=C.max.h;cv.setAttribute("aria-label","Draw your signature");pad.appendChild(cv);ctx=cv.getContext&&cv.getContext("2d");
on(cv,"pointerdown",function(e){if(strokes.length>=C.max.strokes||points>=C.max.points)return;e.preventDefault();try{cv.setPointerCapture(e.pointerId)}catch(x){}var p=pt(e);cur=[p[0],p[1]];strokes.push(cur);points++;redraw()});
on(cv,"pointermove",function(e){if(!cur||points>=C.max.points)return;var p=pt(e),n=cur.length;if(Math.abs(p[0]-cur[n-2])+Math.abs(p[1]-cur[n-1])<2)return;cur.push(p[0],p[1]);points++;redraw()});
var end=function(){cur=null};on(cv,"pointerup",end);on(cv,"pointercancel",end);on(cv,"pointerleave",end);return pad}
function openDlg(){lastFocus=d.activeElement;shade.hidden=false;dlg.hidden=false;setTimeout(function(){(nm||send).focus()},30)}
function closeDlg(){shade.hidden=true;dlg.hidden=true;if(acceptBtn&&!acceptBtn.hidden)acceptBtn.focus()}
function success(j){dlg.textContent="";var box=el("div","ok");box.innerHTML=C.i.big;box.appendChild(el("h3",null,"Accepted"));
box.appendChild(el("p",null,"Thanks, "+j.acceptance.name+". The owner has been told. Keep your receipt: it shows what you accepted and when."));
if(j.receipt_url&&/^https:\\/\\//.test(j.receipt_url)){var a=el("a",null,"Download your receipt (PDF)");a.href=j.receipt_url;a.target="_blank";a.rel="noopener noreferrer";box.appendChild(a);
box.appendChild(el("p","note","The link works for 30 days. This is an acceptance record, not a legal e-signature."))}
var x=el("button","btn","Close");x.type="button";on(x,"click",closeDlg);var g=el("div","go");g.style.justifyContent="center";g.appendChild(x);box.appendChild(g);dlg.appendChild(box);
C.count++;if(C.accept.show)C.accepted.push({name:j.acceptance.name,at:Date.parse(j.acceptance.accepted_at)||Date.now()});drawDone();x.focus()}
function submit(e){if(e)e.preventDefault();if(busy)return;showErr("");
if(C.owner){showErr("This is your page: viewers accept here. Nothing you do is recorded.");return}
var b=bag();b.name=tr(vin(nm));b.email=tr(vin(em));b.signature=tr(vin(sg));b.agree=chk(agree);
if(!b.name){showErr("Add your full name.");nm.focus();return}if(!b.email){showErr("Add your email.");em.focus();return}
if(!b.signature){showErr("Type your name to sign.");sg.focus();return}if(!b.agree){showErr("Tick \\u201cI agree\\u201d to accept.");agree.focus();return}
if(strokes.length&&!pad.hidden)b.drawn=strokes.filter(function(s){return s.length>=2});
busy=true;send.disabled=true;send.textContent="Accepting\\u2026";
call("accept",b).then(function(j){busy=false;success(j)},function(x){busy=false;send.disabled=false;send.textContent=C.accept.label;showErr(x.message)})}
function buildDlg(r){shade=el("div","shade");shade.hidden=true;r.appendChild(shade);dlg=el("div","dlg");dlg.hidden=true;dlg.setAttribute("role","dialog");dlg.setAttribute("aria-modal","true");dlg.setAttribute("aria-labelledby","h");r.appendChild(dlg);
var head=el("div","head"),h=el("h2",null,C.accept.label);h.id="h";head.appendChild(h);var x=el("button","x");x.type="button";x.setAttribute("aria-label","Close");x.innerHTML=C.i.close;head.appendChild(x);dlg.appendChild(head);
dlg.appendChild(el("p","sub",C.owner?"Preview: this is what viewers see. Nothing you do here is recorded.":"Type your name to sign. The owner gets your name and email, and you both get a receipt."));
form=el("form");form.noValidate=true;dlg.appendChild(form);
function field(lab,type,ac,max){var l=el("label",null,lab);var i=el("input");i.type=type;i.autocomplete=ac;i.maxLength=max;l.appendChild(i);i.style.marginTop="4px";form.appendChild(l);return i}
nm=field("Full name","text","name",C.max.name);em=field("Email","email","email",254);sg=field("Signature (type your name)","text","off",C.max.sig);
typed=el("div","typed");typed.setAttribute("aria-hidden","true");form.appendChild(typed);on(sg,"input",function(){typed.textContent=vin(sg)});
var sgTouched=false;on(nm,"input",function(){if(!sgTouched){RA(INS,sg,[vin(nm)]);typed.textContent=vin(nm)}});on(sg,"keydown",function(){sgTouched=true});
var row=el("div","row"),dl=el("button","link","Also draw it (optional)");dl.type="button";row.appendChild(dl);var clr=el("button","link","Clear");clr.type="button";clr.hidden=true;row.appendChild(clr);form.appendChild(row);
form.appendChild(buildPad());on(dl,"click",function(){pad.hidden=!pad.hidden;clr.hidden=pad.hidden;dl.textContent=pad.hidden?"Also draw it (optional)":"Don\\u2019t draw";if(!pad.hidden)redraw()});
on(clr,"click",function(){strokes=[];points=0;redraw()});
var ag=el("label","agree");agree=el("input");agree.type="checkbox";ag.appendChild(agree);ag.appendChild(el("span",null,"I agree. "+C.statement));form.appendChild(ag);
err=el("div","err");err.hidden=true;err.setAttribute("role","alert");form.appendChild(err);
var go=el("div","go");send=el("button","btn",C.accept.label);send.type="submit";go.appendChild(send);form.appendChild(go);
form.appendChild(el("p","note","An acceptance record, not a legal e-signature. aired keeps your name, email, the time, the page version and a keyed hash of your network address."));
on(form,"submit",submit);on(x,"click",closeDlg);on(shade,"click",closeDlg)}
function build(){if(!d.body||d.getElementById("__aired-closing"))return;
host=el("div");host.id="__aired-closing";root=RA(AS,host,[{mode:"closed"}]);var st=el("style");st.textContent=C.css;root.appendChild(st);var r=el("div","r");root.appendChild(r);
bar=el("div","bar");bar.setAttribute("role","group");bar.setAttribute("aria-label","Next steps");r.appendChild(bar);
if(C.accept){doneEl=el("span","done");doneEl.hidden=true;bar.appendChild(doneEl)}
if(C.cta&&/^https:\\/\\//.test(C.cta.url)){var a=el("a","b "+(C.accept?"alt":"main"));a.innerHTML=C.i.cal;a.appendChild(el("span",null,C.cta.label));a.href=C.cta.url;a.target="_blank";a.rel="noopener noreferrer";a.title=C.cta.label;
on(a,"click",function(){if(!C.owner)call("cta",{},true).catch(function(){})});bar.appendChild(a)}
if(C.accept){acceptBtn=el("button","b main");acceptBtn.type="button";acceptBtn.innerHTML=C.i.pen;acceptBtn.appendChild(el("span",null,C.accept.label));acceptBtn.setAttribute("aria-haspopup","dialog");bar.appendChild(acceptBtn);buildDlg(r);on(acceptBtn,"click",openDlg);drawDone()}
["keydown","keyup","keypress","touchstart","touchmove","touchend","wheel"].forEach(function(t){on(r,t,function(e){if(t==="keydown"&&e.key==="Escape"&&dlg&&!dlg.hidden)closeDlg();e.stopPropagation()},{passive:t!=="keydown"})});
d.body.appendChild(host)}
if(d.readyState==="loading")on(d,"DOMContentLoaded",build);else build();
})();</script>`;
}

/**
 * The bar for a page being served, or "" when there's nothing to show: no
 * CTA or Accept on, no owner, an embed, or no secret. `plan` is the
 * owner's: Accept shows only on Pro (lib/closing-limits.ts). `recipient`
 * is the open's recipient key, so a CTA click is counted under the same
 * person. The signed-in owner gets a preview whose clicks never count.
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
  const gate = await pageGate(opts.secret, opts.id, opts.gate);
  const token = await mintClosingToken(opts.secret, {
    pageId: opts.id, load: newLoadKey(), owner, expSec: Math.floor(opts.nowMs / 1000) + CLOSING_TOKEN_SECONDS, gate, version: opts.version, recipient: owner ? "" : opts.recipient,
  });
  const accepted = accept !== null ? await opts.accepted().catch(() => []) : [];
  return closingPanelScript({
    origin: opts.origin, id: opts.id, token, cta, accept: accept === null ? null : { label: accept.label, signers: accept.signers, show: accept.show }, accepted, owner,
  });
}

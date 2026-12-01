/**
 * The comment button and side panel a page gets when its owner turned
 * comments on (lib/comments.ts has the rules, routes/comments.ts the calls).
 *
 * Served pages run in an opaque origin (middleware/security.ts), so like
 * the data layer and the slide beacon this is a small script injected
 * before the page's own scripts, carrying a signed comment token
 * (lib/collect-token.ts). It keeps the token and fetch in a closure and
 * removes its own <script> tag, so the page's scripts can't read either
 * from the DOM, and sends it with a null-prototype request init, so no
 * Object.prototype getter the page adds can read it. Posting, replying,
 * resolving and deleting only run for a trusted event (a person, not page
 * script), so the page can't post in a viewer's name. The button and panel live in a closed shadow root, so the
 * page's CSS can't restyle them and theirs can't leak into the page; keys
 * and touches inside never reach the page (a deck doesn't turn its slides
 * while someone types).
 *
 * A deck's comment points at the slide on screen; on any page, text the
 * viewer selects is quoted. On a phone a deck's button sits top-right,
 * clear of the slide controls at the bottom. The colours are the site's tokens
 * (packages/ui-tokens/tokens.css): Midnight, or Daylight when the viewer's
 * system is light.
 */

import { COMMENT_BODY_MAX, COMMENT_EMAIL_MAX, COMMENT_NAME_MAX, COMMENT_QUOTE_MAX, COMMENT_TOKEN_SECONDS } from "./comments.ts";
import { mintCommentToken, pageGate, usableSecret } from "./collect-token.ts";
import { scriptJson } from "./collect-runtime.ts";

export type CommentPanelConfig = {
  origin: string;
  id: string;
  token: string;
  /** Open threads now, for the button's count. */
  open: number;
  /** The signed-in owner is looking at their own page: no name or email asked, and they can resolve. */
  owner: boolean;
  /** On an "only these people" page: the email the visitor confirmed at the gate, which their comments carry. */
  verifiedEmail: string | null;
  /** Something already sits in the bottom-right corner (the badge, or the Pro PDF button): sit above it. */
  raised: boolean;
};

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.r{--bg:#0a0a0b;--surface:#111113;--surface-2:#18181b;--border:#222225;--border-strong:#34343a;--text-1:#ededef;--text-2:#a1a1a6;--text-3:#84848a;--primary:#ededef;--on-primary:#0a0a0b;--ring:#7c6aef;--danger:#f87171;--ok:#34d399;--chip:#18181b;
--ease:cubic-bezier(.16,1,.3,1);font:400 14px/1.5 'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:var(--text-1);-webkit-font-smoothing:antialiased;color-scheme:dark}
@media (prefers-color-scheme:light){.r{--bg:#f7f7f8;--surface:#fff;--surface-2:#f1f1f3;--border:#e4e4e7;--border-strong:#d4d4d8;--text-1:#111113;--text-2:#52525b;--text-3:#6b6b73;--primary:#111113;--on-primary:#fff;--ring:#5b4bd0;--danger:#dc2626;--ok:#15803d;--chip:#f1f1f3;color-scheme:light}}
button,input,textarea{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.fab{position:fixed;right:14px;bottom:var(--b,14px);z-index:2147483646;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:999px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text-1);font-size:13px;font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.2),0 6px 20px rgba(0,0,0,.18);transition:transform .2s var(--ease)}
.fab:hover{transform:translateY(-1px)}
@media (max-width:640px){.deck .fab{top:14px;bottom:auto}}
.fab svg{width:15px;height:15px;flex:none}
.fab .n{font-variant-numeric:tabular-nums;color:var(--text-2)}
.shade{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.35)}
.panel{position:fixed;top:0;right:0;z-index:2147483647;width:min(380px,100vw);height:100%;display:flex;flex-direction:column;background:var(--bg);border-left:1px solid var(--border);box-shadow:0 18px 40px -14px rgba(0,0,0,.6);transform:translateX(100%);visibility:hidden;transition:transform .2s var(--ease),visibility 0s linear .2s}
.panel.on{transform:none;visibility:visible;transition:transform .2s var(--ease)}
@media (max-width:640px){.panel{top:auto;bottom:0;width:100%;height:85vh;height:85dvh;border-left:0;border-top:1px solid var(--border);border-radius:16px 16px 0 0;transform:translateY(100%)}}
@media (min-width:641px){.shade{display:none}}
@media (prefers-reduced-motion:reduce){.panel,.panel.on,.fab{transition:none}}
.head{display:flex;align-items:center;gap:8px;padding:12px 12px 12px 16px;border-bottom:1px solid var(--border)}
.head h2{margin:0;font-size:15px;font-weight:600;flex:1}
.x{all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:8px;color:var(--text-2)}
.x:hover{background:var(--surface-2);color:var(--text-1)}
.x svg{width:16px;height:16px}
.tabs{display:flex;gap:4px;padding:8px 12px 0}
.tab{all:unset;cursor:pointer;padding:6px 10px;border-radius:8px;font-size:13px;color:var(--text-2)}
.tab[aria-selected=true]{background:var(--surface-2);color:var(--text-1);font-weight:500}
.list{flex:1;overflow:auto;padding:8px 12px 16px;overscroll-behavior:contain}
.empty{padding:32px 8px;text-align:center;color:var(--text-3);font-size:13px}
.t{padding:12px;margin-top:8px;border:1px solid var(--border);border-radius:12px;background:var(--surface)}
.t.done{opacity:.7}
.who{display:flex;align-items:baseline;gap:6px;font-size:13px;min-width:0}
.who b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tag{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--chip);color:var(--text-2)}
.when{color:var(--text-3);font-size:12px;margin-left:auto;white-space:nowrap}
.body{margin:4px 0 0;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere}
.chip{all:unset;display:inline-block;max-width:100%;margin-top:6px;padding:2px 8px;border-radius:6px;background:var(--chip);color:var(--text-2);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button.chip{cursor:pointer}
button.chip:hover{color:var(--text-1)}
.q{font-style:italic}
.reps{margin-top:8px;padding-left:10px;border-left:2px solid var(--border)}
.rep{margin-top:8px}
.acts{display:flex;gap:4px;margin-top:8px}
.link{all:unset;cursor:pointer;font-size:12px;font-weight:500;color:var(--text-2);padding:2px 6px;border-radius:6px}
.link:hover{background:var(--surface-2);color:var(--text-1)}
.compose{border-top:1px solid var(--border);padding:12px;display:flex;flex-direction:column;gap:8px;background:var(--bg)}
.row{display:flex;gap:8px}
.row>*{flex:1;min-width:0}
textarea,input{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface);font-size:14px;outline:none}
textarea{resize:vertical;min-height:64px;max-height:40vh}
textarea:focus,input:focus{border-color:var(--ring)}
.anchor{display:flex;align-items:center;gap:6px;min-width:0}
.anchor .chip{margin:0}
.hint{font-size:12px;color:var(--text-3)}
.go{display:flex;align-items:center;gap:8px}
.go .hint{flex:1}
.btn{all:unset;cursor:pointer;height:32px;padding:0 14px;border-radius:8px;background:var(--primary);color:var(--on-primary);font-size:13px;font-weight:500;display:inline-flex;align-items:center}
.btn[disabled]{opacity:.5;cursor:default}
.err{font-size:12px;color:var(--danger)}
.mini{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.mini textarea{min-height:48px}
.mini .go{justify-content:flex-end}
`;

const ICON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v7h-6l-3.5 3v-3h-1.5z"/></svg>`;
const CLOSE = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;

/** Styles in the page itself, for the shadow host: hidden in print and while a deck presents idle. */
const HOST_CSS = `<style>#__aired-comments{all:initial}html.aired-idle #__aired-comments{opacity:0;pointer-events:none}@media print{#__aired-comments{display:none!important}}</style>`;

/** The script (after the sandbox shim, before the page's own scripts). */
export function commentPanelScript(cfg: CommentPanelConfig): string {
  const C = {
    base: `${cfg.origin}/c/${encodeURIComponent(cfg.id)}/comments`,
    token: cfg.token,
    open: cfg.open,
    owner: cfg.owner,
    email: cfg.owner ? null : cfg.verifiedEmail,
    b: cfg.raised ? 50 : 14,
    css: CSS,
    icon: ICON,
    close: CLOSE,
    max: { body: COMMENT_BODY_MAX, name: COMMENT_NAME_MAX, email: COMMENT_EMAIL_MAX, quote: COMMENT_QUOTE_MAX },
  };
  return `${HOST_CSS}<script>(function(){
var me=document.currentScript;if(me&&me.parentNode)me.parentNode.removeChild(me);
var C=${scriptJson(C)},F=window.fetch&&window.fetch.bind(window),d=document;
var W=window,RA=W.Reflect&&Reflect.apply,JS=JSON.stringify,OC=Object.create,OK=Object.keys,GD=Object.getOwnPropertyDescriptor,
AS=Element.prototype.attachShadow,CE=Document.prototype.createElement,CTN=Document.prototype.createTextNode,AEL=EventTarget.prototype.addEventListener,RJ=W.Response&&Response.prototype.json,TR=String.prototype.trim,
AP=Node.prototype.appendChild,CN=Node.prototype.contains,SA=Element.prototype.setAttribute,RMA=Element.prototype.removeAttribute,FO=HTMLElement.prototype.focus,
SP=Event.prototype.stopPropagation,PD=Event.prototype.preventDefault,STO=W.setTimeout,
TC=GD(Node.prototype,"textContent"),IH=GD(Element.prototype,"innerHTML"),STP=GD(Element.prototype,"scrollTop"),
TAV=GD(HTMLTextAreaElement.prototype,"value"),INV=GD(HTMLInputElement.prototype,"value"),KEY=GD(KeyboardEvent.prototype,"key"),CK=GD(KeyboardEvent.prototype,"ctrlKey"),MKK=GD(KeyboardEvent.prototype,"metaKey");
var TAS=TAV&&TAV.set;TAV=TAV&&TAV.get;INV=INV&&INV.get;TC=TC&&TC.set;IH=IH&&IH.set;STP=STP&&STP.set;KEY=KEY&&KEY.get;CK=CK&&CK.get;MKK=MKK&&MKK.get;
if(!F||!RA||!AS||!RJ||!TAV||!TAS||!INV||!TC||!IH||!AP||!SA)return;
/* Every DOM call on the panel's own nodes goes through these, captured before the page's scripts run, so a page that patches prototypes later never gets a handle on them. */
function tr(v){return RA(TR,String(v),[])}function vta(x){return RA(TAV,x,[])}function vin(x){return RA(INV,x,[])}
function on(t,type,fn,o){RA(AEL,t,o===undefined?[type,fn]:[type,fn,o])}
function ap(p,c){RA(AP,p,[c]);return c}function txt(e,v){RA(TC,e,[v])}function att(e,n,v){RA(SA,e,[n,String(v)])}function rma(e,n){RA(RMA,e,[n])}
function hid(e,b){if(b)att(e,"hidden","");else rma(e,"hidden")}function dis(e,b){if(b)att(e,"disabled","");else rma(e,"disabled")}
function html(e,v){RA(IH,e,[v])}function fo(e){try{RA(FO,e,[])}catch(x){}}function stop(e){RA(SP,e,[])}function prevent(e){RA(PD,e,[])}
function key(e){return KEY?RA(KEY,e,[]):e.key}function mod(e){return!!(MKK?RA(MKK,e,[]):e.metaKey)||!!(CK?RA(CK,e,[]):e.ctrlKey)}
function bag(){return OC(null)}
/* Plain loops, never Array.prototype methods: a page that patches them never receives the panel's nodes or callbacks. */
function each(a,fn){for(var i=0;i<a.length;i++)fn(a[i],i)}function keep(a,fn){var o=[];for(var i=0;i<a.length;i++)if(fn(a[i]))o[o.length]=a[i];return o}
var threads=null,tab="open",quote="",slideNow=0,isOpen=false,host,root,fab,count,panel,shade,list,tabs,ta,nm,em,chipRow,err,post,busy=false;
function el(t,c,x){var e=RA(CE,d,[t]);if(c)att(e,"class",c);if(x!=null)txt(e,x);return e}
function btn(c,x){var b=el("button",c,x);att(b,"type","button");return b}
function call(op,b){var o=bag(),k=OK(b);for(var i=0;i<k.length;i++)o[k[i]]=b[k[i]];o.token=C.token;
var h=bag();h["Content-Type"]="text/plain";var init=bag();init.method="POST";init.headers=h;init.body=JS(o);init.credentials="omit";init.cache="no-store";
return F(C.base+"/"+op,init)
.then(function(r){return RA(RJ,r,[]).catch(function(){return{}}).then(function(j){if(!r.ok)throw new Error(j&&typeof j.error==="string"?j.error:"Something went wrong. Try again.");return j})})}
function deckSlide(){var s=d.querySelector("[data-aired-slide]:not(.aired-off)");return s?parseInt(s.getAttribute("data-aired-slide"),10)||0:0}
function ago(iso){var s=(Date.now()-Date.parse(iso))/1e3;if(!(s>=0))s=0;if(s<60)return"just now";if(s<3600)return Math.floor(s/60)+"m ago";if(s<86400)return Math.floor(s/3600)+"h ago";if(s<604800)return Math.floor(s/86400)+"d ago";return new Date(iso).toLocaleDateString()}
function toSlide(n){try{location.hash="#/"+n}catch(e){}}
function anchorChips(a,box){if(!a)return false;var any=false;if(a.slide){var s=btn("chip","Slide "+a.slide);att(s,"title","Go to slide "+a.slide);on(s,"click",function(){toSlide(a.slide)});ap(box,s);ap(box,RA(CTN,d,[" "]));any=true}
if(a.quote){var q=el("span","chip q","\\u201c"+a.quote+"\\u201d");att(q,"title",a.quote);ap(box,q);any=true}return any}
function who(a,iso){var w=el("div","who");ap(w,el("b",null,a.name));if(a.is_owner)ap(w,el("span","tag","Owner"));ap(w,el("span","when",ago(iso)));return w}
function viewerFields(){var o=bag();if(C.owner)return o;var n=tr(vin(nm)),e=C.email||(em?tr(vin(em)):"");if(!n||!e){throw new Error(C.email?"Add your name below, so the owner knows who wrote it.":"Add your name and email below, so the owner knows who wrote it.")}o.name=n;if(!C.email)o.email=e;return o}
function setCount(){var n=threads?keep(threads,function(t){return t.status==="open"}).length:C.open;txt(count,n>0?String(n):"");hid(count,n<=0);att(fab,"aria-label",n>0?"Comments ("+n+" open)":"Comments")}
function render(){txt(list,"");var open=0,done=0;each(threads||[],function(t){if(t.status==="open")open++;else done++});
txt(tabs[0],"Open"+(open?" ("+open+")":""));txt(tabs[1],"Resolved"+(done?" ("+done+")":""));att(tabs[0],"aria-selected",tab==="open");att(tabs[1],"aria-selected",tab==="resolved");
if(threads===null){ap(list,el("div","empty","Loading\\u2026"));return}
var shown=keep(threads,function(t){return t.status===tab});
if(!shown.length){ap(list,el("div","empty",tab==="open"?(C.owner?"No open comments.":"No comments yet. Be the first."):"Nothing resolved yet."));return}
each(shown,function(t){ap(list,threadEl(t))});setCount()}
function threadEl(t){var box=el("div","t"+(t.status==="resolved"?" done":""));ap(box,who(t.author,t.created_at));var an=el("div");if(anchorChips(t.anchor,an))ap(box,an);
ap(box,el("p","body",t.body));
if(t.replies.length){var reps=el("div","reps");each(t.replies,function(r){var e=el("div","rep");ap(e,who(r.author,r.created_at));ap(e,el("p","body",r.body));ap(reps,e)});ap(box,reps)}
var acts=el("div","acts"),rb=btn("link","Reply");ap(acts,rb);
if(C.owner){var sb=btn("link",t.status==="open"?"Resolve":"Reopen");on(sb,"click",function(e){if(!e.isTrusted)return;dis(sb,true);call("resolve",{thread:t.id,resolved:t.status==="open"}).then(function(j){swap(j.thread)},function(e){dis(sb,false);showErr(e.message)})});ap(acts,sb);
var db=btn("link","Delete");var armed=false;on(db,"click",function(e){if(!e.isTrusted)return;if(!armed){armed=true;txt(db,"Delete for good?");return}dis(db,true);call("delete",{thread:t.id}).then(function(){if(threads){threads=keep(threads,function(x){return x.id!==t.id})}showErr("");render();setCount()},function(e){dis(db,false);showErr(e.message)})});ap(acts,db)}
ap(box,acts);var mini=false;
on(rb,"click",function(){if(mini)return;mini=true;var m=el("div","mini"),x=el("textarea");att(x,"maxlength",C.max.body);att(x,"placeholder","Reply\\u2026");att(x,"aria-label","Reply");var g=el("div","go"),send=btn("btn","Reply");ap(g,send);ap(m,x);ap(m,g);ap(box,m);fo(x);
on(send,"click",function(e){if(!e.isTrusted)return;var body=tr(vta(x));if(!body)return;var b;try{b=viewerFields()}catch(e){showErr(e.message);return}b.thread=t.id;b.body=body;dis(send,true);
call("reply",b).then(function(j){swap(j.thread)},function(e){dis(send,false);showErr(e.message)})})});
return box}
function swap(t){if(!threads)return;for(var i=0;i<threads.length;i++)if(threads[i].id===t.id){threads[i]=t;break}showErr("");render()}
function showErr(m){txt(err,m||"");hid(err,!m)}
function load(){call("list",{}).then(function(j){threads=j.threads||[];render();setCount()},function(e){threads=[];render();showErr(e.message)})}
function readSelection(){try{var s=window.getSelection&&window.getSelection();if(!s||s.isCollapsed||!s.rangeCount)return"";var n=s.anchorNode;if(n&&RA(CN,host,[n]))return"";return String(s).replace(/\\s+/g," ").trim().slice(0,C.max.quote)}catch(e){return""}}
function drawAnchor(){txt(chipRow,"");var any=false;
if(slideNow){ap(chipRow,el("span","chip","On slide "+slideNow));any=true}
if(quote){var q=el("span","chip q","\\u201c"+quote+"\\u201d");att(q,"title",quote);ap(chipRow,q);var rm=btn("link","Remove");att(rm,"aria-label","Don't quote this text");on(rm,"click",function(){quote="";drawAnchor()});ap(chipRow,rm);any=true}
if(!any)ap(chipRow,el("span","hint","Select text on the page to quote it."));}
function openPanel(){slideNow=deckSlide();var s=readSelection();if(s)quote=s;drawAnchor();isOpen=true;att(panel,"class","panel on");hid(shade,false);att(fab,"aria-expanded","true");if(threads===null)load();RA(STO,W,[function(){fo(ta)},50])}
function closePanel(){isOpen=false;att(panel,"class","panel");hid(shade,true);att(fab,"aria-expanded","false");fo(fab)}
function submit(){if(busy)return;var body=tr(vta(ta));if(!body){fo(ta);return}var b;try{b=viewerFields()}catch(e){showErr(e.message);return}
b.body=body;var a=bag();if(slideNow)a.slide=slideNow;if(quote)a.quote=quote;if(a.slide||a.quote)b.anchor=a;busy=true;dis(post,true);showErr("");
call("new",b).then(function(j){busy=false;dis(post,false);RA(TAS,ta,[""]);quote="";drawAnchor();var nt=[j.thread];each(threads||[],function(x){nt[nt.length]=x});threads=nt;tab="open";render();setCount();if(STP)RA(STP,list,[0])},function(e){busy=false;dis(post,false);showErr(e.message)})}
function build(){if(!d.body||d.getElementById("__aired-comments"))return;
host=el("div");att(host,"id","__aired-comments");root=RA(AS,host,[{mode:"closed"}]);
var st=el("style");txt(st,C.css);ap(root,st);var r=el("div","r"+(d.querySelector("[data-aired-slide]")?" deck":""));att(r,"style","--b:"+C.b+"px");ap(root,r);
fab=btn("fab");att(fab,"aria-haspopup","dialog");att(fab,"aria-expanded","false");html(fab,C.icon);ap(fab,el("span",null,"Comment"));count=ap(fab,el("span","n"));ap(r,fab);
shade=el("div","shade");hid(shade,true);ap(r,shade);
panel=el("div","panel");att(panel,"role","dialog");att(panel,"aria-label","Comments");ap(r,panel);
var head=el("div","head");ap(head,el("h2",null,"Comments"));var x=btn("x");att(x,"aria-label","Close comments");html(x,C.close);ap(head,x);ap(panel,head);
var tb=el("div","tabs");att(tb,"role","tablist");tabs=[btn("tab","Open"),btn("tab","Resolved")];each(tabs,function(b,i){att(b,"role","tab");on(b,"click",function(){tab=i?"resolved":"open";render()});ap(tb,b)});ap(panel,tb);
list=ap(panel,el("div","list"));
var cp=el("div","compose");chipRow=ap(cp,el("div","anchor"));
ta=el("textarea");att(ta,"maxlength",C.max.body);att(ta,"placeholder","Add a comment\\u2026");att(ta,"aria-label","Comment");ap(cp,ta);
if(!C.owner){var row=el("div","row");nm=el("input");att(nm,"maxlength",C.max.name);att(nm,"placeholder","Your name");att(nm,"aria-label","Your name");att(nm,"autocomplete","name");ap(row,nm);if(!C.email){em=el("input");att(em,"type","email");att(em,"maxlength",C.max.email);att(em,"placeholder","Your email");att(em,"aria-label","Your email, only the page's owner sees it");att(em,"autocomplete","email");ap(row,em)}ap(cp,row)}
err=el("div","err");hid(err,true);att(err,"role","alert");ap(cp,err);
var go=el("div","go");ap(go,el("span","hint",C.owner?"Commenting as the page's owner":C.email?"As "+C.email+", the email you confirmed. Others who can open the page see your name and comment.":"Anyone who can open this page sees your name and comment. Only the owner sees your email."));post=btn("btn","Post");ap(go,post);ap(cp,go);ap(panel,cp);
on(fab,"pointerdown",function(){var s=readSelection();if(s)quote=s});
on(fab,"click",function(){isOpen?closePanel():openPanel()});
on(x,"click",closePanel);on(shade,"click",closePanel);on(post,"click",function(e){if(e.isTrusted)submit()});
on(ta,"keydown",function(e){if(e.isTrusted&&key(e)==="Enter"&&mod(e)){prevent(e);submit()}});
each(["keydown","keyup","keypress","touchstart","touchmove","touchend","wheel"],function(t){on(r,t,function(e){if(t==="keydown"&&isOpen&&key(e)==="Escape"){closePanel()}stop(e)},{passive:t!=="keydown"})});
on(d,"selectionchange",function(){if(!isOpen)return;var s=readSelection();if(s&&s!==quote){quote=s;drawAnchor()}});
on(W,"hashchange",function(){if(isOpen){var n=deckSlide();if(n!==slideNow){slideNow=n;drawAnchor()}}});
setCount();ap(d.body,host)}
if(d.readyState==="loading")on(d,"DOMContentLoaded",build);else build();
})();</script>`;
}

/**
 * The panel for a page being served, or "" when comments are off, the page
 * has no owner, it's an embed, or there's no secret to sign with.
 * `viewerId` is the signed-in visitor: only the page's owner is named in
 * the token; everyone else gets 0.
 */
export async function commentPanelFor(opts: {
  secret: string;
  origin: string;
  id: string;
  ownerId: number | null;
  allowComments: boolean;
  embed: boolean;
  viewerId: number | null;
  /** The email an "only these people" visitor confirmed at the gate (routes/access.ts), else null. */
  verifiedEmail: string | null;
  /** The page's gate material (lib/access-list.ts gateMaterial). */
  gate: string | null;
  open: () => Promise<number>;
  raised: boolean;
  nowMs: number;
}): Promise<string> {
  if (!opts.allowComments || opts.ownerId === null || opts.embed || !usableSecret(opts.secret)) return "";
  const owner = opts.viewerId !== null && opts.viewerId === opts.ownerId;
  const gate = await pageGate(opts.secret, opts.id, opts.gate);
  const email = owner ? null : opts.verifiedEmail;
  const token = await mintCommentToken(opts.secret, opts.id, owner ? opts.ownerId : 0, Math.floor(opts.nowMs / 1000) + COMMENT_TOKEN_SECONDS, gate, email);
  const open = await opts.open().catch(() => 0);
  return commentPanelScript({ origin: opts.origin, id: opts.id, token, open, owner, verifiedEmail: email, raised: opts.raised });
}

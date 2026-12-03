/**
 * The page's Data button and panel ("every number shows its source"), and
 * the download control on its tables. routes/data-panel.ts answers its
 * calls; routes/viewer.ts decides who gets it.
 *
 * A page gets it when it has data sources or named datasets and its owner
 * shows the panel (data_panel: everyone, the default; owner: only the
 * signed-in owner; hidden), or when the owner lets viewers download tables.
 * Viewers need no account.
 *
 * Like the comment panel and the data layer, it's a small script injected
 * before the page's own: it keeps its token and fetch in a closure, removes
 * its own <script> tag, and draws in a closed shadow root, so the page's
 * CSS can't restyle it and the page's scripts can't read the token from the
 * DOM. The token (d1.<page>.<exp>.<gate>.<o|v>.<p|d>.<sig>) names one page,
 * its gate (PIN or people list: a change ends it), whether the signed-in
 * owner is looking, and what it's for (p: the panel's calls; d: a download
 * link, 15 minutes). It can't save, read entries or watch anything else.
 *
 * What the page can do with it:
 *   data-source="sales" data-field="total"   on a figure: clicking it opens the
 *                                            panel at that dataset and column
 *   data-aired-updated="sales"               filled with "Updated 12 min ago",
 *                                            kept current (empty value: newest dataset)
 *   aired.sources.list()                     → Promise of the panel's datasets
 *
 * It follows each dataset with the page's own aired.data.subscribe(name),
 * so a source refresh pushed over the page's socket updates the open panel
 * and the "Updated X ago" labels within about a second.
 *
 * Downloads go through worker routes (an <a download> of a blob doesn't
 * work from the sandbox's opaque origin): a dataset's CSV/XLSX link, and a
 * table's cells posted once to get a one-use link.
 */

import { scriptJson } from "./collect-runtime.ts";
import { pageGate, usableSecret } from "./collect-token.ts";

export const PANEL_TOKEN_SECONDS = 24 * 3600;
export const DOWNLOAD_TOKEN_SECONDS = 15 * 60;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mac(secret: string, message: string): Promise<string> {
  if (!usableSecret(secret)) throw new Error("SESSION_SECRET is missing or too short");
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-data-panel:v1:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type PanelPurpose = "p" | "d";

/**
 * `owner`: the page owner's account id when the token is for them, else null.
 * The id is in the token, so it counts as the owner's only while that account
 * still owns the page (routes/data-panel.ts): after a transfer, the old
 * owner's open tab is a viewer's.
 */
export async function mintPanelToken(secret: string, pageId: string, expSec: number, gate: string, owner: number | null, purpose: PanelPurpose = "p"): Promise<string> {
  const body = `d1.${pageId}.${expSec}.${gate}.${owner !== null ? `o${owner}` : "v"}.${purpose}`;
  return `${body}.${await mac(secret, body)}`;
}

export type PanelCheck = { ok: true; gate: string; ownerId: number | null } | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" | "wrong_purpose" };

export async function verifyPanelToken(secret: string, pageId: string, token: unknown, nowSec: number, purpose: PanelPurpose = "p"): Promise<PanelCheck> {
  if (typeof token !== "string" || token.length > 220) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 7 || parts[0] !== "d1") return { ok: false, reason: "malformed" };
  const [, page, exp, gate, who, use, sig] = parts as [string, string, string, string, string, string, string];
  if (!PAGE_ID.test(page) || !/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{11}$/.test(gate) || (who !== "v" && !/^o\d{1,16}$/.test(who)) || (use !== "p" && use !== "d")) return { ok: false, reason: "malformed" };
  if (!sameText(sig, await mac(secret, parts.slice(0, 6).join(".")))) return { ok: false, reason: "bad_signature" };
  if (page !== pageId) return { ok: false, reason: "wrong_page" };
  if (use !== purpose) return { ok: false, reason: "wrong_purpose" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  return { ok: true, gate, ownerId: who === "v" ? null : Number(who.slice(1)) };
}

export type PanelConfig = {
  origin: string;
  id: string;
  token: string;
  /** Draw the Data button (sources or datasets, and the owner shows it to this visitor). */
  panel: boolean;
  /** Put a CSV/XLSX control on the page's tables. */
  tables: boolean;
  owner: boolean;
};

const ICON_DATA = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><ellipse cx="8" cy="3.8" rx="5" ry="1.8"/><path d="M3 3.8v8.4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V3.8M3 8c0 1 2.2 1.8 5 1.8S13 9 13 8"/></svg>`;
const ICON_X = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const ICON_DL = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/></svg>`;

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.r{--bg:#0a0a0b;--surface:#111113;--surface-2:#18181b;--border:#222225;--border-strong:#34343a;--text-1:#ededef;--text-2:#a1a1a6;--text-3:#84848a;--ring:#4dabf7;--danger:#f87171;--ok:#34d399;--warn:#fbbf24;--hl:rgba(77, 171, 247,.22);
--ease:cubic-bezier(.16,1,.3,1);font:400 14px/1.5 'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:var(--text-1);-webkit-font-smoothing:antialiased;color-scheme:dark}
@media (prefers-color-scheme:light){.r{--bg:#f7f7f8;--surface:#fff;--surface-2:#f1f1f3;--border:#e4e4e7;--border-strong:#d4d4d8;--text-1:#111113;--text-2:#52525b;--text-3:#6b6b73;--ring:#1971c2;--danger:#dc2626;--ok:#15803d;--warn:#b45309;--hl:rgba(25, 113, 194,.14);color-scheme:light}}
button,a{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.fab{position:fixed;left:14px;bottom:14px;z-index:2147483646;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:999px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text-1);font-size:13px;font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.2),0 6px 20px rgba(0,0,0,.18);transition:transform .2s var(--ease),opacity .2s}
.fab:hover{transform:translateY(-1px)}
.fab svg{width:15px;height:15px;flex:none}
.fab .dot{width:6px;height:6px;border-radius:50%;background:var(--ok)}
.fab .dot.err{background:var(--danger)}
.shade{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.35)}
.panel{position:fixed;top:0;left:0;z-index:2147483647;width:min(420px,100vw);height:100%;display:flex;flex-direction:column;background:var(--bg);border-right:1px solid var(--border);box-shadow:0 18px 40px -14px rgba(0,0,0,.6);transform:translateX(-100%);visibility:hidden;transition:transform .2s var(--ease),visibility 0s linear .2s}
.panel.on{transform:none;visibility:visible;transition:transform .2s var(--ease)}
@media (max-width:640px){.panel{top:auto;bottom:0;width:100%;height:85vh;height:85dvh;border-right:0;border-top:1px solid var(--border);border-radius:16px 16px 0 0;transform:translateY(100%)}}
@media (min-width:641px){.shade{display:none}}
@media (prefers-reduced-motion:reduce){.panel,.panel.on,.fab{transition:none}}
.head{display:flex;align-items:center;gap:8px;padding:12px 12px 12px 16px;border-bottom:1px solid var(--border)}
.head h2{margin:0;font-size:15px;font-weight:600;flex:1}
.x{all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:8px;color:var(--text-2)}
.x:hover{background:var(--surface-2);color:var(--text-1)}
.x svg{width:16px;height:16px}
.list{flex:1;overflow:auto;padding:4px 12px 16px;overscroll-behavior:contain}
.empty,.msg{padding:28px 8px;text-align:center;color:var(--text-3);font-size:13px}
.d{padding:12px;margin-top:10px;border:1px solid var(--border);border-radius:12px;background:var(--surface);transition:box-shadow .3s}
.d.hl{box-shadow:0 0 0 2px var(--ring)}
.top{display:flex;align-items:baseline;gap:8px;min-width:0}
.top b{font-weight:600;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.count{margin-left:auto;color:var(--text-3);font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums}
.desc{margin:2px 0 0;color:var(--text-2);font-size:13px}
.meta{margin-top:6px;display:flex;flex-wrap:wrap;gap:4px 10px;color:var(--text-3);font-size:12px}
.meta .err{color:var(--danger)}
.meta .src{color:var(--text-2)}
.tw{margin-top:10px;max-height:240px;overflow:auto;border:1px solid var(--border);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:5px 8px;text-align:left;white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis;border-bottom:1px solid var(--border)}
th{position:sticky;top:0;background:var(--surface-2);font-weight:600;color:var(--text-2)}
td.num,th.num{text-align:right}
th.hl,td.hl{background:var(--hl)}
tr:last-child td{border-bottom:0}
.more{color:var(--text-3);font-size:12px;margin-top:6px}
.acts{display:flex;gap:6px;margin-top:10px}
.btn{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);font-size:12px;font-weight:500;color:var(--text-1);background:var(--surface)}
.btn:hover{background:var(--surface-2)}
.btn svg{width:13px;height:13px}
.btn[aria-disabled=true]{opacity:.5;cursor:default}
.sec{margin:18px 4px 0;font-size:12px;font-weight:600;color:var(--text-3);text-transform:uppercase;letter-spacing:.04em}
.foot{padding:10px 16px;border-top:1px solid var(--border);color:var(--text-3);font-size:12px}
.tdl{position:fixed;z-index:2147483645;display:inline-flex;gap:2px;padding:2px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface);box-shadow:0 4px 14px rgba(0,0,0,.18);opacity:0;pointer-events:none;transition:opacity .15s}
.tdl.on{opacity:1;pointer-events:auto}
.tdl button{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border-radius:6px;font-size:12px;font-weight:500;color:var(--text-1)}
.tdl button:hover{background:var(--surface-2)}
.tdl svg{width:12px;height:12px}
@media print{.fab,.tdl,.panel,.shade{display:none!important}}
`;

/** The script a served page gets (after the sandbox shim, before the page's own scripts). */
export function dataPanelScript(cfg: PanelConfig): string {
  const D = { base: `${cfg.origin}/c/${encodeURIComponent(cfg.id)}`, token: cfg.token, panel: cfg.panel, tables: cfg.tables, owner: cfg.owner };
  return `<script>(function(){
var D=${scriptJson(D)},F=window.fetch&&window.fetch.bind(window),J=JSON.stringify,doc=document,me=doc.currentScript;
try{if(me&&me.parentNode)me.parentNode.removeChild(me)}catch(e){}
if(!F)return;
var CSS=${scriptJson(CSS)},IC=${scriptJson({ data: ICON_DATA, x: ICON_X, dl: ICON_DL })};
var host,root,R,fab,panel,shade,listEl,tdl,cur=null,loading=null,lastFocus=null,hoverTable=null,hideT=0;
function el(t,c,txt){var e=doc.createElement(t);if(c)e.className=c;if(txt!=null)e.textContent=txt;return e}
function post(op,body){var b={token:D.token};for(var k in body)b[k]=body[k];
return F(D.base+"/"+op,{method:"POST",headers:{"Content-Type":"text/plain"},body:J(b),credentials:"omit",cache:"no-store"})
.then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok){var e=new Error(j.error||("aired answered "+r.status));e.code=j.code;throw e}return j})})}
function ago(iso){if(!iso)return"not loaded yet";var s=Math.max(0,(Date.now()-Date.parse(iso))/1000);
if(s<45)return"just now";if(s<90)return"1 min ago";if(s<3600)return Math.round(s/60)+" min ago";if(s<5400)return"1 hour ago";if(s<86400)return Math.round(s/3600)+" hours ago";var d=Math.round(s/86400);return d===1?"yesterday":d+" days ago"}
function inT(iso){if(!iso)return"";var s=(Date.parse(iso)-Date.now())/1000;if(s<60)return"any minute";if(s<3600)return"in "+Math.round(s/60)+" min";if(s<86400)return"in "+Math.round(s/3600)+" h";return"in "+Math.round(s/86400)+" d"}
var watched={},again=0;
function changed(){clearTimeout(again);again=setTimeout(function(){list(true).then(function(){if(panel&&panel.classList.contains("on"))render()}).catch(function(){})},250)}
function watch(){var A=window.aired,ds=cur&&cur.datasets||[];if(!A||!A.data||typeof A.data.subscribe!=="function")return;
ds.forEach(function(d){if(watched[d.name]||d.per_viewer)return;var first=true;watched[d.name]=1;try{A.data.subscribe(d.name,function(){if(first){first=false;return}changed()})}catch(e){}})}
function list(force){if(loading&&!force)return loading;loading=post("sources",{}).then(function(j){cur=j;stamp();watch();return j},function(e){loading=null;throw e});return loading}
function newest(){if(!cur)return null;var t=null;for(var i=0;i<cur.datasets.length;i++){var u=cur.datasets[i].updated_at;if(u&&(!t||u>t))t=u}return t}
function stamp(){var els=doc.querySelectorAll("[data-aired-updated]");for(var i=0;i<els.length;i++){var n=els[i].getAttribute("data-aired-updated"),t=null;
if(cur){if(!n)t=newest();else for(var k=0;k<cur.datasets.length;k++)if(cur.datasets[k].name===n)t=cur.datasets[k].updated_at}
els[i].textContent=cur?"Updated "+ago(t):""}}
function build(){if(host)return;host=el("div");host.setAttribute("data-aired-ui","data");
root=host.attachShadow({mode:"closed"});var st=el("style");st.textContent=CSS;root.appendChild(st);R=el("div","r");root.appendChild(R);
["keydown","keyup","keypress","touchstart","touchmove","wheel"].forEach(function(t){R.addEventListener(t,function(e){e.stopPropagation()},{passive:t!=="keydown"})});
if(D.panel){fab=el("button","fab");fab.type="button";fab.setAttribute("aria-label","Data on this page: sources and downloads");fab.innerHTML=IC.data;fab.appendChild(el("span",null,"Data"));
fab.addEventListener("click",function(){open()});fab.addEventListener("mouseenter",function(){list().catch(function(){})},{once:true});R.appendChild(fab);
shade=el("div","shade");shade.hidden=true;shade.addEventListener("click",close);R.appendChild(shade);
panel=el("aside","panel");panel.setAttribute("role","dialog");panel.setAttribute("aria-label","Data on this page");
var head=el("div","head"),h=el("h2",null,"Data on this page"),x=el("button","x");x.type="button";x.setAttribute("aria-label","Close");x.innerHTML=IC.x;x.addEventListener("click",close);
head.appendChild(h);head.appendChild(x);panel.appendChild(head);listEl=el("div","list");panel.appendChild(listEl);
var foot=el("div","foot");foot.textContent="Fetched by aired from the owner's sources. Numbers on the page come from these datasets.";panel.appendChild(foot);
panel.addEventListener("keydown",function(e){if(e.key==="Escape")close()});R.appendChild(panel)}
if(D.tables){tdl=el("div","tdl");tdl.setAttribute("role","group");tdl.setAttribute("aria-label","Download this table");
["CSV","XLSX"].forEach(function(f){var b=el("button");b.type="button";b.innerHTML=IC.dl;b.appendChild(doc.createTextNode(f));b.addEventListener("click",function(){if(hoverTable)tableDl(hoverTable,f.toLowerCase(),b)});tdl.appendChild(b)});
tdl.addEventListener("mouseenter",function(){clearTimeout(hideT)});tdl.addEventListener("mouseleave",hideSoon);R.appendChild(tdl)}
(doc.body||doc.documentElement).appendChild(host)}
function open(focus){build();if(!panel)return;lastFocus=doc.activeElement;panel.classList.add("on");shade.hidden=false;listEl.textContent="";listEl.appendChild(el("div","msg","Loading…"));
list(true).then(function(){render(focus)},function(e){listEl.textContent="";listEl.appendChild(el("div","msg",e.message||"Couldn't load the data."))});
setTimeout(function(){var x=panel.querySelector(".x");if(x)x.focus()},50)}
function close(){if(!panel)return;panel.classList.remove("on");shade.hidden=true;if(lastFocus&&lastFocus.focus)try{lastFocus.focus()}catch(e){}}
function isNum(v){return typeof v==="number"}
function cellText(v){if(v==null)return"";if(typeof v==="object")return J(v);return String(v)}
function dlLink(label,href,name){var a=el("a","btn");a.innerHTML=IC.dl;a.appendChild(doc.createTextNode(label));if(href){a.href=href;a.rel="nofollow";a.setAttribute("aria-label","Download "+name+" as "+label)}else a.setAttribute("aria-disabled","true");return a}
function render(focus){listEl.textContent="";var ds=cur.datasets||[];
if(!ds.length){listEl.appendChild(el("div","empty","No data yet."))}
ds.forEach(function(d){var card=el("section","d");card.setAttribute("data-name",d.name);
if(d.per_viewer){var pt=el("div","top");pt.appendChild(el("b",null,d.name));card.appendChild(pt);
card.appendChild(el("p","desc","Each person on this page connects their own "+(d.app||"")+" account. Only you see your rows: not the page's owner, not anyone else."));
var pm=el("div","meta");pm.appendChild(el("span","src",d.summary||""));card.appendChild(pm);
var pa=el("div","acts"),go=el("a","btn");go.textContent="Open yours";go.href=d.connect_url;go.target="_blank";go.rel="noopener noreferrer";pa.appendChild(go);card.appendChild(pa);listEl.appendChild(card);return}
var top=el("div","top");top.appendChild(el("b",null,d.name));top.appendChild(el("span","count",d.rows==null?"":d.rows+(d.rows===1?" row":" rows")));card.appendChild(top);
if(d.description)card.appendChild(el("p","desc",d.description));
var m=el("div","meta");m.appendChild(el("span","src",d.summary||""));m.appendChild(el("span",null,"Updated "+ago(d.updated_at)));
if(d.next_refresh_at)m.appendChild(el("span",null,"Next refresh "+inT(d.next_refresh_at)));else if(d.schedule_text)m.appendChild(el("span",null,d.schedule_text));
if(d.status==="error")m.appendChild(el("span","err",D.owner&&d.error?"Last refresh failed: "+d.error:"Last refresh failed; showing the last good data"));card.appendChild(m);
var cols=d.columns||[],rows=d.preview||[];
if(cols.length&&rows.length){var tw=el("div","tw"),t=el("table"),thead=el("thead"),tr=el("tr");
cols.forEach(function(c){var th=el("th",null,c);th.setAttribute("data-col",c);if(rows.length&&isNum(rows[0][c]))th.className="num";tr.appendChild(th)});thead.appendChild(tr);t.appendChild(thead);var tb=el("tbody");
rows.forEach(function(r){var tr2=el("tr");cols.forEach(function(c){var v=r[c],td=el("td",isNum(v)?"num":null,cellText(v));td.setAttribute("data-col",c);td.title=cellText(v);tr2.appendChild(td)});tb.appendChild(tr2)});
t.appendChild(tb);tw.appendChild(t);card.appendChild(tw);if(d.rows>rows.length)card.appendChild(el("div","more","Showing "+rows.length+" of "+d.rows+" rows. Download for all of them."))}
var acts=el("div","acts");acts.appendChild(dlLink("CSV",d.csv_url,d.name));acts.appendChild(dlLink("XLSX",d.xlsx_url,d.name));
if(!d.csv_url&&d.rows)acts.appendChild(el("span","more",cur.downloads_off||"Downloads are off for this page."));card.appendChild(acts);listEl.appendChild(card)});
if(D.tables){var ts=pageTables();if(ts.length){listEl.appendChild(el("div","sec","Tables on this page"));
ts.forEach(function(t,i){var card=el("section","d"),top=el("div","top");top.appendChild(el("b",null,tableName(t,i)));top.appendChild(el("span","count",(t.rows.length-1)+" rows"));card.appendChild(top);
var acts=el("div","acts");["CSV","XLSX"].forEach(function(f){var b=el("button","btn");b.type="button";b.innerHTML=IC.dl;b.appendChild(doc.createTextNode(f));b.addEventListener("click",function(){tableDl(t,f.toLowerCase(),b)});acts.appendChild(b)});
card.appendChild(acts);listEl.appendChild(card)})}}
if(focus)highlight(focus.name,focus.field)}
function highlight(name,field){var card=listEl.querySelector('[data-name="'+String(name).replace(/["\\\\]/g,"")+'"]');if(!card)return;
var all=listEl.querySelectorAll(".hl");for(var i=0;i<all.length;i++)all[i].classList.remove("hl");card.classList.add("hl");
if(field){var cells=card.querySelectorAll("[data-col]");for(var j=0;j<cells.length;j++)if(cells[j].getAttribute("data-col")===field)cells[j].classList.add("hl");
var th=card.querySelector('th.hl');if(th&&th.scrollIntoView)try{th.scrollIntoView({block:"nearest",inline:"center"})}catch(e){}}
try{card.scrollIntoView({block:"start",behavior:"smooth"})}catch(e){card.scrollIntoView()}}
function pageTables(){var out=[],ts=doc.querySelectorAll("table");for(var i=0;i<ts.length;i++){if(ts[i].rows&&ts[i].rows.length>1)out.push(ts[i])}return out}
function tableName(t,i){var c=t.caption&&t.caption.textContent.trim();return c||t.getAttribute("aria-label")||t.getAttribute("data-name")||("Table "+(i+1))}
function tableData(t){var rows=[],max=0;for(var i=0;i<t.rows.length;i++){var r=[],cs=t.rows[i].cells;for(var j=0;j<cs.length;j++){r.push((cs[j].innerText||cs[j].textContent||"").replace(/\\s+/g," ").trim());var span=Math.min(cs[j].colSpan||1,50);for(var k=1;k<span;k++)r.push("")}max=Math.max(max,r.length);rows.push(r)}
var head=rows.shift()||[];while(head.length<max)head.push("");for(var h=0;h<head.length;h++)if(!head[h])head[h]="column_"+(h+1);return{columns:head,rows:rows}}
function tableDl(t,fmt,btn){var data=tableData(t),i=Array.prototype.indexOf.call(doc.querySelectorAll("table"),t);if(btn)btn.setAttribute("aria-disabled","true");
post("table",{format:fmt,name:tableName(t,i<0?0:i),columns:data.columns,rows:data.rows}).then(function(j){if(btn)btn.removeAttribute("aria-disabled");var a=el("a");a.href=j.url;a.rel="nofollow";a.style.display="none";R.appendChild(a);a.click();setTimeout(function(){a.remove()},1000)},
function(e){if(btn){btn.removeAttribute("aria-disabled");btn.title=e.message||"Couldn't make the file"}})}
function placeTdl(t){if(!tdl)return;var b=t.getBoundingClientRect();if(b.width<80||b.height<30)return;hoverTable=t;clearTimeout(hideT);
tdl.style.top=Math.max(4,b.top+4)+"px";tdl.style.left=Math.max(4,Math.min(window.innerWidth-150,b.right-150))+"px";tdl.classList.add("on")}
function hideSoon(){clearTimeout(hideT);hideT=setTimeout(function(){if(tdl)tdl.classList.remove("on");hoverTable=null},300)}
function onClick(e){if(!D.panel)return;var t=e.target;if(!t||!t.closest)return;var f=t.closest("[data-source]");if(!f||(host&&host.contains(f)))return;
if(t.closest("a[href],button,input,select,textarea,label"))return;open({name:f.getAttribute("data-source"),field:f.getAttribute("data-field")})}
function marks(){var fs=doc.querySelectorAll("[data-source]");if(!fs.length||!D.panel)return;
var s=el("style");s.textContent="[data-source]{cursor:pointer}[data-source]:hover{text-decoration:underline dotted;text-underline-offset:3px}";(doc.head||doc.documentElement).appendChild(s);
for(var i=0;i<fs.length;i++)if(!fs[i].title)fs[i].title="From "+fs[i].getAttribute("data-source")+". Click to see the data behind it."}
function start(){build();marks();doc.addEventListener("click",onClick);
if(doc.querySelector("[data-aired-updated]")){list().catch(function(){});setInterval(stamp,30000)}
if(D.tables){doc.addEventListener("mouseover",function(e){var t=e.target&&e.target.closest&&e.target.closest("table");if(t&&!(host&&host.contains(t))&&t.rows&&t.rows.length>1)placeTdl(t);else if(hoverTable&&!(e.target&&tdl&&host.contains(e.target)))hideSoon()},true);
addEventListener("scroll",function(){if(tdl)tdl.classList.remove("on")},true)}
if(D.panel&&window.aired&&window.aired.data)list().catch(function(){})}
var a=window.aired&&typeof window.aired==="object"?window.aired:{},S=a.sources&&typeof a.sources==="object"?a.sources:{};S.list=function(){return list().then(function(j){return j.datasets})};S.open=function(name,field){open(name?{name:name,field:field}:null)};a.sources=S;window.aired=a;
if(doc.readyState==="loading")doc.addEventListener("DOMContentLoaded",start);else start();
})();</script>`;
}

/** The panel script for a page being served, or "" when there's nothing to show or no secret to sign with. */
export async function dataPanelFor(opts: { secret: string; origin: string; id: string; gate: string | null; panel: boolean; tables: boolean; owner: boolean; ownerId: number | null; nowMs: number }): Promise<string> {
  if ((!opts.panel && !opts.tables) || !usableSecret(opts.secret)) return "";
  const gate = await pageGate(opts.secret, opts.id, opts.gate);
  const token = await mintPanelToken(opts.secret, opts.id, Math.floor(opts.nowMs / 1000) + PANEL_TOKEN_SECONDS, gate, opts.owner ? opts.ownerId : null);
  return dataPanelScript({ origin: opts.origin, id: opts.id, token, panel: opts.panel, tables: opts.tables, owner: opts.owner });
}

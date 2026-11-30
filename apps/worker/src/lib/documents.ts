/**
 * PDF documents: an uploaded PDF becomes an aired page whose HTML is the
 * document viewer below, with the original file kept in R2 at
 * pages/<id>/file.pdf (routes/documents.ts stores and serves it).
 *
 * Nothing here parses a PDF. The upload only checks the file starts like a
 * PDF and counts pages with one linear byte scan (an estimate: page objects
 * inside compressed object streams aren't seen). The file is drawn by
 * pdf.js (Mozilla's PDF reader, vendored in apps/web/vendor/pdfjs) in the
 * visitor's browser, inside the page sandbox, with scripting off.
 *
 * Because the viewer is an ordinary page, everything a page has works on a
 * document unchanged: PIN, "only these people", view limits, expiry,
 * recipient links, opens and alerts. Per-page tracking reuses the deck
 * hooks: the viewer's stage is one element with data-aired-slide set to
 * the page on screen, and it toggles the aired-off class whenever the page
 * changes, which is what the open beacon (lib/open-beacon.ts) and the slide
 * beacon (lib/slide-beacon.ts) watch.
 *
 * The viewer gets the link to its file at serve time (docConfigScript,
 * injected by routes/viewer.ts), signed for the page and its current gate,
 * so a PIN or list change ends it, and only when D1 says the page is a
 * document (page_files), so HTML that merely copies the viewer gets nothing.
 *
 * Only Web Crypto and import-free modules, so tests load it directly.
 */

import { scriptJson } from "./collect-runtime.ts";

/** The pdf.js build under apps/web/vendor/pdfjs/<version>/. */
export const PDFJS_VERSION = "6.5.438";
export const PDFJS_BASE = `/vendor/pdfjs/${PDFJS_VERSION}`;

/** Where a document's original file lives in R2. */
export const docFileKey = (id: string): string => `pages/${id}/file.pdf`;

/** The marker the served HTML carries: the viewer's own script. */
export const DOC_SCRIPT_ID = "aired-doc-js";

export function servedIsDoc(html: string): boolean {
  return html.includes(`<script id="${DOC_SCRIPT_ID}">`);
}

// --- The upload's checks -------------------------------------------------------

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

/** Whether the bytes start like a PDF: "%PDF-" within the first 1024 bytes (as readers allow). */
export function looksLikePdf(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length - PDF_MAGIC.length, 1024);
  for (let i = 0; i <= end; i++) {
    let ok = true;
    for (let j = 0; j < PDF_MAGIC.length; j++) {
      if (bytes[i + j] !== PDF_MAGIC[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const isSpace = (b: number) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c || b === 0x00;
const isNameChar = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39);

/**
 * Pages, counted as "/Type /Page" names (not /Pages) in one pass over the
 * bytes: linear, no backtracking, no allocation. An estimate: a PDF whose
 * page objects sit in compressed object streams shows none, and that's
 * null ("couldn't tell"), never a refusal. The viewer counts for real.
 */
export function estimatePages(bytes: Uint8Array): number | null {
  const TYPE = [0x2f, 0x54, 0x79, 0x70, 0x65]; // "/Type"
  const PAGE = [0x2f, 0x50, 0x61, 0x67, 0x65]; // "/Page"
  let count = 0;
  const n = bytes.length;
  let i = 0;
  while (i < n - 10) {
    if (bytes[i] !== 0x2f) {
      i++;
      continue;
    }
    let j = 0;
    while (j < 5 && bytes[i + j] === TYPE[j]) j++;
    if (j < 5) {
      i++;
      continue;
    }
    let k = i + 5;
    // "/Type" itself must end there ("/Types" is another name).
    if (k < n && isNameChar(bytes[k]!)) {
      i = k;
      continue;
    }
    // At most 16 bytes of whitespace between the two names: bounded, so this stays linear.
    let skipped = 0;
    while (k < n && skipped < 16 && isSpace(bytes[k]!)) {
      k++;
      skipped++;
    }
    let m = 0;
    while (m < 5 && k + m < n && bytes[k + m] === PAGE[m]) m++;
    if (m === 5 && (k + 5 >= n || !isNameChar(bytes[k + 5]!))) count++;
    i = k;
  }
  return count > 0 ? count : null;
}

/**
 * The uploaded file's name as the download will give it: letters, digits,
 * spaces, dots, dashes and underscores, at most 100 characters, ending in
 * .pdf. "document.pdf" when nothing is left.
 */
export function cleanFileName(raw: unknown): string {
  const base = typeof raw === "string" ? raw.split(/[\\/]/).pop() ?? "" : "";
  const kept = base.replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9 ._-]+/g, " ").replace(/\s+/g, " ").replace(/^[\s.]+|[\s.]+$/g, "").slice(0, 96);
  return `${kept || "document"}.pdf`;
}

/** A title from a cleaned file name: as written, minus ".pdf", underscores as spaces. */
export function titleFromFileName(name: string): string {
  return name.replace(/\.pdf$/i, "").replace(/[_]+/g, " ").trim().slice(0, 200) || "Document";
}

// --- The link to the file --------------------------------------------------------

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function mac(secret: string, message: string): Promise<Uint8Array> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  // Its own purpose string: no other token signed with the secret passes for this one.
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-docs:file:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const GATE = /^[A-Za-z0-9_-]{11}$/;

/**
 * How a file link was handed out: "-" with the page itself, "o" to its
 * signed-in owner, or through a data room (the room id and the room's gate,
 * so the file route can check the room still holds the page).
 */
export type FileVia = { kind: "page" } | { kind: "owner" } | { kind: "room"; roomId: string; roomGate: string };

const viaText = (v: FileVia) => (v.kind === "page" ? "-" : v.kind === "owner" ? "o" : `${v.roomId}${v.roomGate}`);
const VIA = /^(?:-|o|[A-Za-z0-9]{12}[A-Za-z0-9_-]{11})$/;

/**
 * The link a viewer fetches its file with: page, expiry, the page's gate
 * (lib/collect-token.ts pageGate), whether it may be saved ("d": the owner
 * allows downloads; "v": view only) and how it was handed out, signed.
 * Format: f1.<page>.<exp>.<gate>.<d|v>.<via>.<sig>.
 */
export async function mintFileGrant(secret: string, pageId: string, expSec: number, gate: string, download: boolean, via: FileVia = { kind: "page" }): Promise<string> {
  const body = `f1.${pageId}.${expSec}.${gate}.${download ? "d" : "v"}.${viaText(via)}`;
  return `${body}.${b64url((await mac(secret, body)).subarray(0, 18))}`;
}

export type FileGrantCheck =
  | { ok: true; gate: string; exp: number; download: boolean; via: FileVia }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" };

export async function verifyFileGrant(secret: string, pageId: string, token: unknown, nowSec: number): Promise<FileGrantCheck> {
  if (typeof token !== "string" || token.length > 300) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 7 || parts[0] !== "f1") return { ok: false, reason: "malformed" };
  const [, page, exp, gate, mode, via, sig] = parts as [string, string, string, string, string, string, string];
  if (!PAGE_ID.test(page) || !/^\d{1,12}$/.test(exp) || !GATE.test(gate) || (mode !== "d" && mode !== "v") || !VIA.test(via)) return { ok: false, reason: "malformed" };
  const given = fromB64url(sig);
  if (given === null) return { ok: false, reason: "malformed" };
  if (!sameBytes(given, (await mac(secret, `f1.${page}.${exp}.${gate}.${mode}.${via}`)).subarray(0, 18))) return { ok: false, reason: "bad_signature" };
  if (page !== pageId) return { ok: false, reason: "wrong_page" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  const v: FileVia = via === "-" ? { kind: "page" } : via === "o" ? { kind: "owner" } : { kind: "room", roomId: via.slice(0, 12), roomGate: via.slice(12) };
  return { ok: true, gate, exp: Number(exp), download: mode === "d", via: v };
}

export const docFileUrl = (origin: string, id: string, grant: string, download = false): string =>
  `${origin}/p/${encodeURIComponent(id)}/doc.pdf?t=${encodeURIComponent(grant)}${download ? "&dl=1" : ""}`;

// --- The viewer --------------------------------------------------------------------

export type DocConfig = {
  /** Fetched by the viewer for drawing. */
  file: string;
  /** The Download button's link, or null when the owner (or the room) turned downloads off. */
  download: string | null;
  /** Pages shown at most (lib/doc-limits.ts). */
  maxPages: number;
  /** pdf.js and its data, on aired's own origin. */
  lib: string;
  worker: string;
  cmaps: string;
  fonts: string;
  wasm: string;
  iccs: string;
};

export function docConfig(origin: string, file: string, download: string | null, maxPages: number): DocConfig {
  const base = `${origin}${PDFJS_BASE}`;
  return {
    file, download, maxPages,
    lib: `${base}/pdf.min.mjs`, worker: `${base}/pdf.worker.min.mjs`,
    cmaps: `${base}/cmaps/`, fonts: `${base}/standard_fonts/`, wasm: `${base}/wasm/`, iccs: `${base}/iccs/`,
  };
}

/** The config the viewer reads, as an inert JSON script for the page's <head>. */
export function docConfigScript(cfg: DocConfig): string {
  return `<script id="aired-doc-cfg" type="application/json">${scriptJson(cfg)}</script>`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const VIEWER_CSS = `*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;height:100%;background:#1b1b1d;color:#ececee;font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{display:flex;flex-direction:column;overflow:hidden}
#bar{display:flex;align-items:center;gap:8px;height:48px;padding:0 10px;background:#111113;border-bottom:1px solid #2a2a2e;flex:none}
#bar h1{flex:1;min-width:0;margin:0;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#bar button,#bar a{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:36px;height:34px;padding:0 10px;border:1px solid #2f2f34;border-radius:8px;background:#1d1d21;color:inherit;font:inherit;text-decoration:none;cursor:pointer}
#bar button:hover,#bar a:hover{background:#26262b}
#bar button:disabled{opacity:.4;cursor:default}
#bar button:focus-visible,#bar a:focus-visible,#thumbs button:focus-visible{outline:2px solid #8ab4ff;outline-offset:2px}
#count{min-width:72px;text-align:center;font-variant-numeric:tabular-nums;color:#b8b8be}
#wrap{flex:1;display:flex;min-height:0}
#thumbs{width:148px;flex:none;overflow-y:auto;padding:10px;background:#151517;border-right:1px solid #2a2a2e}
#thumbs[hidden]{display:none}
#thumbs button{display:block;width:100%;margin:0 0 10px;padding:4px;border:2px solid transparent;border-radius:6px;background:none;color:#9d9da3;font:12px/1.2 inherit;cursor:pointer}
#thumbs button[aria-current="true"]{border-color:#8ab4ff;color:#fff}
#thumbs canvas{display:block;width:100%;height:auto;background:#fff;border-radius:2px}
#thumbs span{display:block;margin-top:4px;text-align:center}
#stage{flex:1;position:relative;display:flex;align-items:center;justify-content:center;min-width:0;overflow:hidden;touch-action:pan-y pinch-zoom}
#stage canvas{display:block;max-width:100%;max-height:100%;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.45)}
#msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;color:#b8b8be}
#msg[hidden]{display:none}
#note{flex:none;padding:6px 12px;background:#2a2412;color:#f1d68a;font-size:12px;text-align:center}
#note[hidden]{display:none}
.nav{position:absolute;top:0;bottom:0;width:18%;border:0;background:none;cursor:pointer}
.nav.prev{left:0}.nav.next{right:0}
@media (max-width:720px){#thumbs{position:absolute;z-index:5;top:48px;bottom:0;left:0;box-shadow:4px 0 20px rgba(0,0,0,.5)}#bar .wide{display:none}#count{min-width:56px}}
@media print{#bar,#thumbs,#note{display:none}}`;

/**
 * The viewer, as the JavaScript the page runs. Plain ES2017 apart from the
 * dynamic import of pdf.js (a module, from aired's origin). It reads its
 * config from #aired-doc-cfg, fetches the file with the signed link, and
 * draws one page at a time, scaled to fit, sharp on high-density screens.
 * Arrow keys, Page Up/Down, Space, Home/End and j/k move; swipe on phones;
 * T toggles thumbnails, F fullscreen; #/3 opens page 3.
 *
 * pdf.js's worker: the page has an opaque origin, where Chrome refuses module
 * workers, so a classic worker made from a blob imports it and the viewer
 * waits for its "ready" before handing it to pdf.js. If that fails, pdf.js
 * draws on the main thread.
 */
const VIEWER_JS = `(function(){
var d=document,w=window;
function $(id){return d.getElementById(id)}
var stage=$("stage"),msg=$("msg"),count=$("count"),prevB=$("prev"),nextB=$("next"),thumbs=$("thumbs"),note=$("note");
function say(t){msg.textContent=t;msg.hidden=false}
var cfgEl=$("aired-doc-cfg"),cfg=null;
try{cfg=cfgEl?JSON.parse(cfgEl.textContent):null}catch(e){cfg=null}
if(!cfg||!cfg.file){say("This document can't be shown here.");return}
if(cfg.download){var dl=$("dl");dl.href=cfg.download;dl.hidden=false}
var doc=null,total=0,cur=1,canvas=d.createElement("canvas"),task=null,pending=0,thumbsDone=false;
canvas.style.visibility="hidden";stage.appendChild(canvas);
function setTracked(n){stage.classList.add("aired-off");stage.setAttribute("data-aired-slide",String(n));stage.classList.remove("aired-off")}
function draw(){if(!doc)return;var n=cur;pending=n;
doc.getPage(n).then(function(page){if(pending!==n)return;
var r=stage.getBoundingClientRect(),pad=w.innerWidth<720?8:28;
var base=page.getViewport({scale:1});
var fit=Math.max(0.1,Math.min((r.width-pad*2)/base.width,(r.height-pad*2)/base.height));
var dpr=Math.min(w.devicePixelRatio||1,3),vp=page.getViewport({scale:fit*dpr});
if(task){try{task.cancel()}catch(e){}}
var next=d.createElement("canvas");next.width=Math.floor(vp.width);next.height=Math.floor(vp.height);
next.style.width=Math.floor(vp.width/dpr)+"px";next.style.height=Math.floor(vp.height/dpr)+"px";
next.setAttribute("role","img");next.setAttribute("aria-label","Page "+n+" of "+total);
task=page.render({canvasContext:next.getContext("2d"),viewport:vp});
task.promise.then(function(){if(pending!==n)return;stage.replaceChild(next,canvas);canvas=next;msg.hidden=true},function(){});
}).catch(function(){say("This page couldn't be drawn.")})}
function go(n){if(!total)return;n=Math.min(Math.max(n,1),total);if(n===cur&&doc&&canvas.width)return;cur=n;
count.textContent=n+" / "+total;prevB.disabled=n<=1;nextB.disabled=n>=total;setTracked(n);
try{history.replaceState(null,"","#/"+n)}catch(e){}
var bs=thumbs.querySelectorAll("button");for(var i=0;i<bs.length;i++){var on=i===n-1;bs[i].setAttribute("aria-current",on?"true":"false");if(on&&!thumbs.hidden&&bs[i].scrollIntoView)bs[i].scrollIntoView({block:"nearest"})}
draw()}
function buildThumbs(){if(thumbsDone||!doc)return;thumbsDone=true;var i=1;
function one(){if(i>total)return;var n=i++;var b=d.createElement("button");b.type="button";b.setAttribute("aria-label","Page "+n);b.setAttribute("aria-current",n===cur?"true":"false");
var c=d.createElement("canvas"),s=d.createElement("span");s.textContent=String(n);b.appendChild(c);b.appendChild(s);b.onclick=function(){go(n);if(w.innerWidth<720)toggleThumbs(false)};thumbs.appendChild(b);
doc.getPage(n).then(function(p){var v=p.getViewport({scale:1}),sc=240/v.width,vp=p.getViewport({scale:sc});c.width=Math.floor(vp.width);c.height=Math.floor(vp.height);
return p.render({canvasContext:c.getContext("2d"),viewport:vp}).promise}).catch(function(){}).then(function(){setTimeout(one,0)})}
one()}
function toggleThumbs(on){thumbs.hidden=on===undefined?!thumbs.hidden:!on;$("tb").setAttribute("aria-pressed",thumbs.hidden?"false":"true");if(!thumbs.hidden)buildThumbs()}
prevB.onclick=function(){go(cur-1)};nextB.onclick=function(){go(cur+1)};
$("hitprev").onclick=function(){go(cur-1)};$("hitnext").onclick=function(){go(cur+1)};
$("tb").onclick=function(){toggleThumbs()};
$("fs").onclick=function(){try{if(d.fullscreenElement)d.exitFullscreen();else d.documentElement.requestFullscreen()}catch(e){}};
d.addEventListener("keydown",function(e){if(e.metaKey||e.ctrlKey||e.altKey)return;var k=e.key;
if(k==="ArrowRight"||k==="ArrowDown"||k==="PageDown"||k===" "||k==="j"){e.preventDefault();go(cur+1)}
else if(k==="ArrowLeft"||k==="ArrowUp"||k==="PageUp"||k==="k"){e.preventDefault();go(cur-1)}
else if(k==="Home"){e.preventDefault();go(1)}else if(k==="End"){e.preventDefault();go(total)}
else if(k==="t"||k==="T")toggleThumbs();else if(k==="f"||k==="F")$("fs").click()});
var sx=0,sy=0;stage.addEventListener("touchstart",function(e){if(e.touches.length===1){sx=e.touches[0].clientX;sy=e.touches[0].clientY}},{passive:true});
stage.addEventListener("touchend",function(e){if(!sx)return;var t=e.changedTouches[0],dx=t.clientX-sx,dy=t.clientY-sy;sx=0;if(Math.abs(dx)>50&&Math.abs(dx)>Math.abs(dy)*1.5)go(dx<0?cur+1:cur-1)},{passive:true});
var rt=0;w.addEventListener("resize",function(){clearTimeout(rt);rt=setTimeout(draw,150)});
function bootWorker(){return new Promise(function(res){var w,done=false;
function fin(v){if(done)return;done=true;if(w)w.removeEventListener("message",on);if(!v&&w){try{w.terminate()}catch(e){}}res(v)}
function on(e){if(e.data&&e.data.action==="ready")fin(w)}
try{w=new Worker(URL.createObjectURL(new Blob(["import("+JSON.stringify(cfg.worker)+").catch(function(){close()})"],{type:"text/javascript"})))}catch(e){res(null);return}
w.addEventListener("message",on);w.addEventListener("error",function(){fin(null)});setTimeout(function(){fin(null)},15000)})}
function start(){var m=/^#\\/(\\d{1,4})$/.exec(location.hash);var want=m?parseInt(m[1],10):1;
import(cfg.lib).then(function(pdfjs){
pdfjs.GlobalWorkerOptions.workerSrc=cfg.worker;
return Promise.all([bootWorker(),fetch(cfg.file,{credentials:"omit"}).then(function(r){if(!r.ok)throw new Error(r.status===403?"expired":"gone");return r.arrayBuffer()})]).then(function(got){
if(got[0])pdfjs.GlobalWorkerOptions.workerPort=got[0];
return pdfjs.getDocument({data:new Uint8Array(got[1]),isEvalSupported:false,enableXfa:false,cMapUrl:cfg.cmaps,cMapPacked:true,standardFontDataUrl:cfg.fonts,wasmUrl:cfg.wasm,iccUrl:cfg.iccs,stopAtErrors:false}).promise})
}).then(function(pdf){doc=pdf;total=Math.min(pdf.numPages,cfg.maxPages||pdf.numPages);
if(pdf.numPages>total){note.textContent="Showing the first "+total+" of "+pdf.numPages+" pages.";note.hidden=false}
if(w.innerWidth>=720&&total>1)toggleThumbs(true);
cur=0;go(want)}).catch(function(e){say(e&&e.message==="expired"?"This link has expired. Reload the page to see the document.":"This document couldn't be opened.")})}
start()})();`;

/**
 * The page a PDF upload becomes. Static: the file's link arrives at serve
 * time in #aired-doc-cfg (routes/viewer.ts). `title` is escaped here; the
 * viewer JS takes nothing from the PDF but pixels.
 */
export function docViewerHtml(opts: { title: string }): string {
  const title = esc(opts.title);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="aired" content="document">
<title>${title}</title>
<style>${VIEWER_CSS}</style>
</head>
<body>
<header id="bar">
<button id="tb" type="button" aria-label="Thumbnails (T)" aria-pressed="false" title="Thumbnails (T)">&#9783;</button>
<h1>${title}</h1>
<button id="prev" type="button" aria-label="Previous page" title="Previous page">&#8592;</button>
<span id="count" aria-live="polite">&ndash;</span>
<button id="next" type="button" aria-label="Next page" title="Next page">&#8594;</button>
<button id="fs" class="wide" type="button" aria-label="Full screen (F)" title="Full screen (F)">&#x26F6;</button>
<a id="dl" href="#" hidden download rel="noopener">Download</a>
</header>
<div id="note" hidden></div>
<div id="wrap">
<nav id="thumbs" aria-label="Pages" hidden></nav>
<main id="stage" data-aired-slide="1" aria-label="Document">
<button id="hitprev" class="nav prev" type="button" tabindex="-1" aria-hidden="true"></button>
<button id="hitnext" class="nav next" type="button" tabindex="-1" aria-hidden="true"></button>
<div id="msg">Loading&hellip;</div>
</main>
</div>
<script id="${DOC_SCRIPT_ID}">${VIEWER_JS}</script>
</body>
</html>`;
}

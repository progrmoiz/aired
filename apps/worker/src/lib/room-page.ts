/**
 * The pages a data room's visitor sees (routes/rooms.ts): the gate (a PIN,
 * or an email and the code sent to it) and the room itself, an index of its
 * items beside a frame showing the one picked. Served on aired's own origin
 * with a nonce CSP, so only these scripts run; every item is a page served
 * by the viewer, sandboxed in its own opaque origin, so nothing inside an
 * item can reach this page or the visitor's aired session.
 *
 * The gate says nothing about the room: not its name, owner or items.
 * Item titles are the owner's words, escaped here and passed to the script
 * as JSON with < > escaped.
 */

const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="9" cy="23" r="3.5" fill="currentColor"/><path d="M9 13a10 10 0 0 1 10 10M9 6a17 17 0 0 1 17 17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;
const LOCK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const BASE_CSS = `:root{color-scheme:dark;--bg:#0a0a0b;--surface:#111113;--surface-2:#18181b;--border:#222225;--border-strong:#3b3b40;--text-1:#ededef;--text-2:#a1a1a6;--text-3:#84848a;--mark:#4dabf7;--ring:rgba(77, 171, 247,.4);--danger:#f87171}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text-1);font:14px/1.5 'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased}
.logo{display:inline-flex;align-items:center;gap:8px;color:var(--text-1);text-decoration:none;font-weight:500;font-size:15px}
.logo svg{width:20px;height:20px;color:var(--mark)}
[hidden]{display:none!important}`;

const GATE_CSS = `${BASE_CSS}
body{display:flex;flex-direction:column}header{padding:20px 24px}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:24px 16px 12vh}
.card{width:100%;max-width:380px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:28px 24px}
.icon{width:40px;height:40px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);display:flex;align-items:center;justify-content:center;margin-bottom:18px;color:var(--text-2)}
.icon svg{width:20px;height:20px}
h1{font-size:18px;font-weight:500;margin:0 0 6px}p{margin:0 0 20px;color:var(--text-2)}
label{display:block;font-size:13px;font-weight:500;color:var(--text-2);margin-bottom:8px}
input{width:100%;height:40px;padding:0 12px;font:inherit;color:var(--text-1);background:var(--bg);border:1px solid var(--border);border-radius:8px;outline:none}
input:focus{border-color:var(--border-strong)}input:focus-visible{box-shadow:0 0 0 2px var(--bg),0 0 0 4px var(--ring)}
button{width:100%;height:40px;margin-top:12px;border:0;border-radius:8px;background:var(--text-1);color:var(--bg);font:inherit;font-weight:500;cursor:pointer}
button[disabled]{opacity:.55;cursor:default}button:focus-visible{outline:none;box-shadow:0 0 0 2px var(--bg),0 0 0 4px var(--ring)}
.err{color:var(--danger);font-size:13px;margin-top:10px}.err:empty{display:none}
.link{all:unset;cursor:pointer;color:var(--text-2);font-size:13px;margin-top:16px;display:inline-block}
footer{padding:16px 24px 24px;text-align:center;font-size:12px;color:var(--text-3)}footer a{color:var(--text-2);text-decoration:none}`;

/** The gate's script: posts JSON to /r/<id>/pin, or /send then /verify, and reloads. */
function gateScript(id: string, mode: "pin" | "email" | "people"): string {
  return `(function(){
var d=document,base=${json(`/r/${id}`)},mode=${json(mode)},email="";
function $(s){return d.getElementById(s)}
function post(p,b){return fetch(base+p,{method:"POST",headers:{"Content-Type":"application/json"},credentials:"same-origin",body:JSON.stringify(b)}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){return{ok:r.ok,body:j}})})}
function msg(j,f){var e=j&&j.error;return typeof e==="string"?e:(e&&e.message)||f}
if(mode==="pin"){$("pin-form").addEventListener("submit",function(e){e.preventDefault();var b=$("pin-go"),v=$("pin").value.trim();if(!v)return;b.disabled=true;$("pin-err").textContent="";
post("/pin",{pin:v}).then(function(r){if(r.ok){location.reload();return}b.disabled=false;$("pin-err").textContent=msg(r.body,"That PIN isn't right.");$("pin").value="";$("pin").focus()}).catch(function(){b.disabled=false;$("pin-err").textContent="Couldn't check that. Try again."})});return}
$("email-form").addEventListener("submit",function(e){e.preventDefault();var b=$("send"),v=$("email").value.trim();if(!v)return;b.disabled=true;$("email-err").textContent="";
post("/send",{email:v}).then(function(r){b.disabled=false;if(!r.ok){$("email-err").textContent=msg(r.body,"Couldn't send a code. Try again.");return}email=v;$("sent-to").textContent=v;$("step-email").hidden=true;$("step-code").hidden=false;$("code").focus()}).catch(function(){b.disabled=false;$("email-err").textContent="Couldn't send a code. Try again."})});
$("code-form").addEventListener("submit",function(e){e.preventDefault();var b=$("open"),v=$("code").value.trim();if(!v)return;b.disabled=true;$("code-err").textContent="";
post("/verify",{email:email,code:v}).then(function(r){if(r.ok){location.reload();return}b.disabled=false;$("code-err").textContent=msg(r.body,"That code isn't right or has expired.")}).catch(function(){b.disabled=false;$("code-err").textContent="Couldn't check that. Try again."})});
$("other").addEventListener("click",function(){$("step-code").hidden=true;$("step-email").hidden=false;$("email").focus()});
})();`;
}

export function roomGatePage(opts: { id: string; mode: "pin" | "email" | "people"; nonce: string }): string {
  const lead = opts.mode === "people"
    ? "Only the people it was shared with can open it. Enter your email and we'll send you a code."
    : "Enter your email and we'll send you a code to open it.";
  const body = opts.mode === "pin"
    ? `<section class="card"><div class="icon">${LOCK}</div><h1>This data room is protected</h1><p>Enter the PIN you were given.</p>
<form id="pin-form" novalidate><label for="pin">PIN</label><input id="pin" type="password" autocomplete="off" maxlength="64" autofocus required>
<button id="pin-go" type="submit">Open</button><p class="err" id="pin-err" role="alert"></p></form></section>`
    : `<section class="card" id="step-email"><div class="icon">${LOCK}</div><h1>This data room is private</h1><p>${lead}</p>
<form id="email-form" novalidate><label for="email">Email</label><input id="email" type="email" autocomplete="email" inputmode="email" placeholder="you@company.com" maxlength="254" autofocus required>
<button id="send" type="submit">Send code</button><p class="err" id="email-err" role="alert"></p></form></section>
<section class="card" id="step-code" hidden><div class="icon">${LOCK}</div><h1>Check your email</h1><p>If <b id="sent-to"></b> has access, we've sent a 6-digit code. It works for 10 minutes.</p>
<form id="code-form" novalidate><label for="code">Code</label><input id="code" type="text" autocomplete="one-time-code" inputmode="numeric" maxlength="7" placeholder="000000" required>
<button id="open" type="submit">Open</button><p class="err" id="code-err" role="alert"></p></form><button class="link" type="button" id="other">Use a different email</button></section>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>Private data room · aired</title><link rel="stylesheet" href="/fonts/fonts.css"><style>${GATE_CSS}</style></head>
<body><header><a class="logo" href="/">${MARK}aired</a></header><main>${body}</main>
<footer>Shared with <a href="/">aired</a></footer>
<script nonce="${opts.nonce}">${gateScript(opts.id, opts.mode)}</script></body></html>`;
}

/** A plain message page: the room is gone, expired, or can't be read right now. */
export function roomMessagePage(title: string, text: string, link: { href: string; text: string } | null = null): string {
  const more = link === null ? "" : `<p><a href="${esc(link.href)}" style="color:var(--text-1)">${esc(link.text)}</a></p>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · aired</title><link rel="stylesheet" href="/fonts/fonts.css"><style>${GATE_CSS}</style></head>
<body><header><a class="logo" href="/">${MARK}aired</a></header><main><section class="card"><h1>${esc(title)}</h1><p>${esc(text)}</p>${more}</section></main></body></html>`;
}

export type ShellItem = { id: string; title: string; kind: "pdf" | "page"; url: string };

const SHELL_CSS = `${BASE_CSS}
body{display:grid;grid-template-columns:280px 1fr;grid-template-rows:56px 1fr;height:100vh;overflow:hidden}
#top{grid-column:1/3;display:flex;align-items:center;gap:12px;padding:0 16px;border-bottom:1px solid var(--border);background:var(--surface)}
#top h1{flex:1;min-width:0;margin:0;font-size:15px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#menu{display:none;height:34px;padding:0 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2);color:inherit;font:inherit;cursor:pointer}
#index{overflow-y:auto;border-right:1px solid var(--border);background:var(--surface);padding:12px 8px}
#index p{margin:4px 10px 10px;font-size:12px;color:var(--text-3);text-transform:uppercase;letter-spacing:.06em}
#index ol{list-style:none;margin:0;padding:0}
#index button{all:unset;box-sizing:border-box;display:flex;gap:10px;align-items:flex-start;width:100%;padding:9px 10px;border-radius:8px;cursor:pointer;color:var(--text-2)}
#index button:hover{background:var(--surface-2);color:var(--text-1)}
#index button[aria-current="true"]{background:var(--surface-2);color:var(--text-1);box-shadow:inset 2px 0 0 var(--mark)}
#index button:focus-visible{outline:2px solid var(--ring);outline-offset:-2px}
#index .n{flex:none;width:22px;color:var(--text-3);font-variant-numeric:tabular-nums}
#index .t{flex:1;min-width:0;overflow-wrap:anywhere}
#index .k{flex:none;font-size:11px;color:var(--text-3);border:1px solid var(--border);border-radius:4px;padding:0 5px;margin-top:2px}
#view{position:relative;background:#1b1b1d}
#view iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
#empty{display:flex;height:100%;align-items:center;justify-content:center;color:var(--text-3)}
@media (max-width:760px){body{grid-template-columns:1fr}#menu{display:inline-block}#index{position:fixed;z-index:4;top:56px;left:0;bottom:0;width:min(86vw,320px);box-shadow:8px 0 30px rgba(0,0,0,.5)}#index:not(.open){display:none}#view{grid-column:1}}`;

/**
 * The room's own script: picks an item (the index, \u2191/\u2193 or j/k, #2 in the
 * URL), shows it in the frame, and counts the time each item is on screen
 * while the tab is visible. Every 30 s, when the tab is hidden and when it
 * closes it sends the load's running totals (text/plain JSON, same origin,
 * no cookie needed: the token says which room, load and person).
 */
function shellScript(): string {
  return `(function(){
var d=document,C=JSON.parse(d.getElementById("room-cfg").textContent),frame=d.getElementById("frame"),idx=d.getElementById("index");
var cur=null,t0=0,ms={},sent=0,dirty=false;
function vis(){return d.visibilityState==="visible"}
function tick(){if(t0&&cur!==null){var t=Date.now();ms[cur]=(ms[cur]||0)+(t-t0);t0=t;dirty=true}}
function send(){if(!C.beat||sent>=600||!dirty)return;sent++;dirty=false;var o={};for(var k in ms)o[k]=Math.round(ms[k]);
var b=JSON.stringify({token:C.beat.token,items:o});
try{if(navigator.sendBeacon&&navigator.sendBeacon(C.beat.url,new Blob([b],{type:"text/plain"})))return}catch(e){}
try{fetch(C.beat.url,{method:"POST",body:b,headers:{"Content-Type":"text/plain"},credentials:"omit",keepalive:true}).catch(function(){})}catch(e){}}
function show(i){if(!C.items.length)return;i=Math.max(0,Math.min(i,C.items.length-1));var it=C.items[i];tick();cur=it.id;t0=vis()?Date.now():0;
frame.src=it.url;frame.title=it.title;d.getElementById("title").textContent=it.title;
var bs=idx.querySelectorAll("button[data-i]");for(var j=0;j<bs.length;j++)bs[j].setAttribute("aria-current",j===i?"true":"false");
try{history.replaceState(null,"","#"+(i+1))}catch(e){}idx.classList.remove("open")}
idx.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button[data-i]");if(b)show(parseInt(b.getAttribute("data-i"),10))});
d.getElementById("menu").addEventListener("click",function(){idx.classList.toggle("open")});
d.addEventListener("keydown",function(e){if(e.metaKey||e.ctrlKey||e.altKey)return;var at=C.items.findIndex(function(x){return x.id===cur});
if(e.key==="ArrowDown"||e.key==="j"){e.preventDefault();show(at+1)}else if(e.key==="ArrowUp"||e.key==="k"){e.preventDefault();show(at-1)}});
d.addEventListener("visibilitychange",function(){if(vis()){if(cur!==null)t0=Date.now()}else{tick();t0=0;send()}});
addEventListener("pagehide",function(){tick();t0=0;send()});
setInterval(function(){if(t0){tick();send()}},30000);
var m=/^#(\\d{1,3})$/.exec(location.hash);show(m?parseInt(m[1],10)-1:0);
})();`;
}

export function roomShellPage(opts: { name: string; items: ShellItem[]; nonce: string; beat: { url: string; token: string } | null; ownerView: boolean }): string {
  const list = opts.items
    .map((it, i) => `<li><button type="button" data-i="${i}" aria-current="false"><span class="n">${i + 1}</span><span class="t">${esc(it.title)}</span>${it.kind === "pdf" ? '<span class="k">PDF</span>' : ""}</button></li>`)
    .join("");
  const cfg = { items: opts.items.map((it) => ({ id: it.id, title: it.title, url: it.url })), beat: opts.beat };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(opts.name)} · aired</title><link rel="stylesheet" href="/fonts/fonts.css"><style>${SHELL_CSS}</style></head>
<body>
<header id="top"><a class="logo" href="/" aria-label="aired">${MARK}</a><button id="menu" type="button" aria-controls="index">Contents</button><h1 id="title">${esc(opts.name)}</h1>${opts.ownerView ? '<span style="font-size:12px;color:var(--text-3)">Your room: your visits aren\'t counted</span>' : ""}</header>
<nav id="index" aria-label="${esc(opts.name)}"><p>${esc(opts.name)}</p><ol>${list}</ol></nav>
<main id="view">${opts.items.length === 0 ? '<div id="empty">Nothing in this room yet.</div>' : ""}<iframe id="frame" title="" ${opts.items.length === 0 ? "hidden" : ""} allow="fullscreen" referrerpolicy="no-referrer"></iframe></main>
<script id="room-cfg" type="application/json">${json(cfg)}</script>
<script nonce="${opts.nonce}">${shellScript()}</script>
</body></html>`;
}

/**
 * Headers for the room's pages: never cached or framed, only its own
 * scripts, frames from aired only: its own origin, and the pages origin
 * (lib/pages-origin.ts) when pages are served there.
 */
export function roomHeaders(nonce: string, pagesOrigin: string | null = null): Headers {
  const frames = pagesOrigin === null ? "'self'" : `'self' ${pagesOrigin}`;
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline' 'self'; font-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; frame-src ${frames}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

/**
 * A page locked to its data rooms, opened at its plain address: says where
 * to go, nothing about the page. It can show in a room's frame (an item
 * that no longer opens). `site`: pages are on the pages origin
 * (lib/pages-origin.ts), where the room on aired.sh frames them and no aired
 * session reaches, so even the owner lands here: the page points them to
 * their rooms on aired.sh, where they open it as the owner.
 */
export function roomOnlyRefusal(site: string | null = null): Response {
  const link = site === null ? null : { href: `${site}/dashboard#rooms`, text: "Your page? Open it from your data rooms on aired." };
  // set, not a spread of roomHeaders' entries: those come back lowercased, and a second
  // spelling would be appended to them (two CSPs, the stricter frame-ancestors winning).
  const headers = roomHeaders("none");
  headers.set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline' 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'${site === null ? "" : ` ${site}`}`);
  // X-Frame-Options can't name another origin: on the pages origin frame-ancestors alone decides.
  if (site === null) headers.set("X-Frame-Options", "SAMEORIGIN");
  else headers.delete("X-Frame-Options");
  return new Response(roomMessagePage("This page opens in a data room", "Open it from the data room link you were sent, or ask the person who shared it.", link), { status: 403, headers });
}

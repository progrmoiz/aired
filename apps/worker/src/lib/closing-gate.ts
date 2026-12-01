/**
 * The lead gate (lib/closing.ts): the page a visitor sees before a page
 * whose owner asks for name and email first. No code is sent: the visitor
 * types their name and email, the form posts JSON to /p/<id>/lead
 * (routes/closing-viewer.ts), which sets the lead_<id> cookie, and the page
 * reloads. Served on aired's own origin with the access gate's nonce CSP
 * and look (lib/access-page.ts), so only this script runs.
 *
 * It shows the page's title (link previews show it anyway) and says plainly
 * that the owner gets the name and email.
 */

import { GATE_CSS, MARK, gateHeaders, newNonce } from "./access-page.ts";
import { PERSON_NAME_MAX } from "./closing.ts";

export { gateHeaders, newNonce };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const USER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>`;

function script(id: string): string {
  const path = JSON.stringify(`/p/${id}/lead`).replace(/</g, "\\u003c");
  return `(function(){
var d=document,$=function(s){return d.getElementById(s)};
$("lead-form").addEventListener("submit",async function(e){e.preventDefault();$("err").textContent="";
var n=$("name").value.trim(),m=$("email").value.trim();
if(!n){$("err").textContent="Add your name.";$("name").focus();return}
if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(m)){$("err").textContent="Enter your email address.";$("email").focus();return}
var b=$("go");b.disabled=true;b.textContent="Opening…";
try{var r=await fetch(${path}+location.search,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:n,email:m}),credentials:"same-origin"});
if(r.ok){location.reload();return}var j={};try{j=await r.json()}catch(x){}
$("err").textContent=(typeof j.error==="string"?j.error:j.error&&j.error.message)||"Could not open the page. Try again."}
catch(x){$("err").textContent="Could not reach aired. Check your connection and try again."}
b.disabled=false;b.textContent="View page"});
})();`;
}

export function leadGatePage(opts: { id: string; title: string; company: boolean; nonce: string }): string {
  const signIn = `/auth/login?return=${encodeURIComponent(`/p/${opts.id}`)}`;
  const title = opts.title.trim() || "Shared page";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · aired</title>
<link rel="preload" href="/fonts/inter-latin-v20.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/fonts/fonts.css">
<style>${GATE_CSS}.lead b{word-break:break-word}input+label{margin-top:14px}</style>
</head>
<body>
<header><a class="logo" href="/">${MARK}aired</a></header>
<main>
  <section class="card" aria-labelledby="h">
    <div class="icon">${USER}</div>
    <h1 id="h">${esc(title)}</h1>
    <p class="lead">Enter your name and ${opts.company ? "work email" : "email"} to view this page. The person who shared it will see them.</p>
    <form id="lead-form" novalidate>
      <label for="name">Name</label>
      <input id="name" name="name" type="text" autocomplete="name" maxlength="${PERSON_NAME_MAX}" placeholder="Your full name" autofocus required>
      <label for="email">${opts.company ? "Work email" : "Email"}</label>
      <input id="email" name="email" type="email" autocomplete="email" inputmode="email" placeholder="${opts.company ? "you@company.com" : "you@example.com"}" maxlength="254" required>
      <button id="go" type="submit">View page</button>
      <p class="err" id="err" role="alert"></p>
      <p class="note">No code needed. aired keeps your name and email for the page's owner; see the <a href="/privacy" style="color:inherit">privacy policy</a>.</p>
    </form>
  </section>
</main>
<footer>Shared with <a href="/">aired</a> · <a href="${esc(signIn)}">Sign in if this is your page</a></footer>
<script nonce="${opts.nonce}">${script(opts.id)}</script>
</body>
</html>`;
}

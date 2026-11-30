/**
 * aired's own sign-in page (GET /auth/login), on aired.sh instead of
 * AuthKit's hosted page. Google and GitHub go straight to the provider
 * through WorkOS; email sends a 6-digit code checked on this page. Every
 * screen says what's happening and that publishing never needs an account.
 *
 * Served with a nonce CSP (signInHeaders). The page's script only calls
 * aired's own /auth/email/* endpoints. No imports, so tests load it directly.
 */

/** Why someone is signing in, which decides the heading and the line under it. */
export type SignInPurpose = 'dashboard' | 'cli' | 'mcp' | 'device' | 'claim' | 'upgrade' | 'page';

export function purposeFor(intent: { port?: number; return?: string }): SignInPurpose {
  if (typeof intent.port === 'number') return 'cli';
  const r = intent.return ?? '';
  if (r.startsWith('/authorize?')) return 'mcp';
  if (r === '/device' || r.startsWith('/device?')) return 'device';
  if (r === '/claim') return 'claim';
  if (r.startsWith('/upgrade')) return 'upgrade';
  if (r.startsWith('/p/')) return 'page';
  return 'dashboard';
}

const NEVER = 'Publishing never needs an account.';

export const COPY: Record<SignInPurpose, { title: string; lede: string }> = {
  dashboard: { title: 'Sign in to aired', lede: `Sign in to see your pages and analytics. ${NEVER}` },
  cli: { title: 'Sign in the aired CLI', lede: `This links the aired command on your computer to your account, so the pages you publish from it stay together. ${NEVER}` },
  mcp: { title: 'Sign in to connect your AI app', lede: `Sign in once, then choose Allow so the app can publish and manage pages in your account. ${NEVER}` },
  device: { title: 'Sign in to approve the CLI', lede: `Sign in, then approve the sign-in you started in your terminal. ${NEVER}` },
  claim: { title: 'Sign in to keep your pages', lede: 'Pages you made without an account move into it, so you can edit them, see views and keep them longer.' },
  upgrade: { title: 'Sign in to upgrade', lede: 'Pro belongs to your aired account. Sign in or make one, then you go straight to checkout.' },
  page: { title: 'Sign in to aired', lede: `Sign in to use this page as you. ${NEVER}` },
};

/** What a failed sign-in says when it comes back here (?error=…). Unknown codes get the generic line. */
export const ERRORS: Record<string, string> = {
  state: 'That sign-in started in another tab or expired. Try again.',
  expired: 'That sign-in took too long and expired. Try again.',
  cancelled: 'Sign-in was cancelled. Pick a way to sign in when you’re ready.',
  workos_unavailable: 'Sign-in is having trouble right now. Try again in a minute.',
  github_unavailable: 'We couldn’t read your GitHub account. Try GitHub again, or use Google or email.',
  rate_limited: 'Too many sign-in attempts from here. Wait a few minutes and try again.',
  '1': 'Something went wrong signing in. Try again.',
};

export function errorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return ERRORS[code] ?? ERRORS['1']!;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`=]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export type SignInPageOptions = {
  purpose: SignInPurpose;
  /** WorkOS on: Google, GitHub and email through WorkOS. Off: GitHub only, as before. */
  workos: boolean;
  /** Where the GitHub-only fallback sends people back (WorkOS off). */
  returnPath: string;
  error?: string | null;
  nonce: string;
  /** CLI sign-in with a website session already here: one click to use it. */
  signedInAs?: { label: string; formToken: string } | null;
};

const GOOGLE_ICON = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
const GITHUB_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>';
const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="9" cy="23" r="3.5" fill="currentColor"/><path d="M9 13a10 10 0 0 1 10 10M9 6a17 17 0 0 1 17 17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>';

const STYLE = `
.si { min-height: calc(100vh - 60px); display: grid; place-items: start center; padding: 48px 0 64px; }
.si-card { width: 100%; max-width: 400px; }
.si h1 { font-size: 26px; line-height: 1.2; letter-spacing: -0.02em; }
.si .lede { font-size: 15px; margin-top: 10px; }
.si-err { margin-top: 18px; padding: 10px 12px; border: 1px solid var(--aired-danger, #f87171); border-radius: 8px; font-size: 14px; color: var(--text-1); }
.si-box { margin-top: 24px; display: grid; gap: 10px; }
.si-btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; min-height: 46px; padding: 0 16px; border-radius: 10px; border: 1px solid var(--border-2); background: var(--surface); color: var(--text-1); font: 500 15px/1 var(--aired-font-sans); cursor: pointer; text-align: center; }
.si-btn:hover { background: var(--surface-2); }
.si-btn:focus-visible, .si input:focus-visible { outline: 2px solid var(--aired-ring, #8b5cf6); outline-offset: 2px; }
.si-btn svg { width: 18px; height: 18px; flex: none; }
.si-btn.primary { background: var(--btn); color: var(--bg); border-color: transparent; }
.si-btn.primary:hover { background: var(--btn-hover); }
.si-btn[disabled] { opacity: .6; cursor: default; }
.si-or { display: flex; align-items: center; gap: 12px; color: var(--text-3); font-size: 13px; margin: 6px 0; }
.si-or::before, .si-or::after { content: ""; flex: 1; height: 1px; background: var(--border); }
.si label.f { display: block; font-size: 13px; color: var(--text-2); margin-bottom: 6px; }
.si input[type=email], .si input[type=text] { width: 100%; min-height: 46px; padding: 0 14px; border-radius: 10px; border: 1px solid var(--border-2); background: var(--bg); color: var(--text-1); font: 400 16px/1 var(--aired-font-sans); }
.si input.code { font: 500 22px/1 var(--mono); letter-spacing: 6px; text-align: center; }
.si-msg { font-size: 14px; color: var(--text-2); min-height: 1em; }
.si-msg.bad { color: var(--aired-danger, #f87171); }
.si-keep { display: flex; gap: 8px; align-items: center; font-size: 14px; color: var(--text-2); margin-top: 6px; }
.si-keep input { width: 16px; height: 16px; accent-color: var(--mark); }
.si-links { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; font-size: 13px; }
.si-links button, .si-link { background: none; border: 0; padding: 0; color: var(--text-2); font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
.si-links button:hover, .si-link:hover { color: var(--text-1); }
.si-foot { margin-top: 28px; font-size: 13px; color: var(--text-3); line-height: 1.55; }
.si-foot a { text-decoration: underline; text-underline-offset: 3px; }
.si-as { padding: 14px; border: 1px solid var(--border); border-radius: 10px; font-size: 14px; color: var(--text-2); }
.si-as b { color: var(--text-1); font-weight: 500; word-break: break-all; }
.hidden { display: none !important; }
@media (max-width: 480px) { .si { padding-top: 28px; } .si h1 { font-size: 23px; } }
`;

// The email step. Talks only to /auth/email/send and /auth/email/verify
// (same origin, JSON). Moves to the code step on any answer to /send, since
// the answer is the same whether or not the address has an account.
const SCRIPT = `
(function(){
var $=function(id){return document.getElementById(id)};
var keep=$("keep"),emailForm=$("email-form"),codeForm=$("code-form");
function remember(){return !keep||keep.checked}
function fixLinks(){document.querySelectorAll("a[data-start]").forEach(function(a){var u=a.getAttribute("data-start");a.href=remember()?u:u+(u.indexOf("?")<0?"?":"&")+"remember=0"})}
if(keep){keep.addEventListener("change",fixLinks)}fixLinks();
if(!emailForm)return;
var email="";
async function post(path,body){var r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json","X-Aired-Request":"1"},body:JSON.stringify(body),credentials:"same-origin"});var j={};try{j=await r.json()}catch(e){}return{ok:r.ok,status:r.status,body:j}}
function busy(b,on,label){b.disabled=on;if(label)b.textContent=label}
function msg(id,text,bad){var m=$(id);m.textContent=text||"";m.classList.toggle("bad",!!bad)}
async function send(){var b=$("send");msg("email-msg","");busy(b,true,"Sending…");
try{var r=await post("/auth/email/send",{email:email});
if(r.ok){$("sent-to").textContent=email;emailForm.classList.add("hidden");codeForm.classList.remove("hidden");$("code").value="";$("code").focus();msg("code-msg","");return true}
msg("email-msg",(r.body&&r.body.error)||"Couldn’t send a code. Try again.",true)}catch(e){msg("email-msg","Couldn’t reach aired. Check your connection and try again.",true)}
finally{busy(b,false,"Email me a code")}return false}
emailForm.addEventListener("submit",function(e){e.preventDefault();var v=$("email").value.trim();if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v)){msg("email-msg","Enter your email address.",true);$("email").focus();return}email=v;send()});
codeForm.addEventListener("submit",async function(e){e.preventDefault();var v=$("code").value.replace(/[\\s-]/g,"");if(!/^\\d{6}$/.test(v)){msg("code-msg","Enter the 6-digit code from the email.",true);return}
var b=$("verify");busy(b,true,"Signing in…");msg("code-msg","");
try{var r=await post("/auth/email/verify",{email:email,code:v,remember:remember()});
if(r.ok&&r.body&&typeof r.body.redirect==="string"){busy(b,true,"Signed in");location.assign(r.body.redirect);return}
msg("code-msg",(r.body&&r.body.error)||"That code didn’t work. Try again.",true);$("code").select()}catch(e){msg("code-msg","Couldn’t reach aired. Check your connection and try again.",true)}
busy(b,false,"Sign in")});
$("code").addEventListener("input",function(){var v=this.value.replace(/\\D/g,"");if(v.length===6&&!$("verify").disabled)codeForm.requestSubmit()});
$("resend").addEventListener("click",function(){send().then(function(ok){if(ok)msg("code-msg","We sent a new code.")})});
$("change").addEventListener("click",function(){codeForm.classList.add("hidden");emailForm.classList.remove("hidden");$("email").focus()});
})();
`;

export function signInPage(o: SignInPageOptions): string {
  const copy = COPY[o.purpose];
  const err = errorMessage(o.error);
  const keep = `<label class="si-keep"><input type="checkbox" id="keep" checked /> Keep me signed in on this device</label>`;
  const providers = o.workos
    ? `<a class="si-btn" data-start="/auth/start/google" href="/auth/start/google">${GOOGLE_ICON}Continue with Google</a>
      <a class="si-btn" data-start="/auth/start/github" href="/auth/start/github">${GITHUB_ICON}Continue with GitHub</a>`
    : `<a class="si-btn" href="/auth/github?return=${encodeURIComponent(o.returnPath)}">${GITHUB_ICON}Continue with GitHub</a>`;
  const email = o.workos
    ? `<div class="si-or">or</div>
      <form id="email-form" novalidate>
        <label class="f" for="email">Email</label>
        <input id="email" type="email" name="email" autocomplete="email" inputmode="email" placeholder="you@example.com" required />
        <p class="si-msg" id="email-msg" role="alert" aria-live="polite"></p>
        <button class="si-btn primary" id="send" type="submit">Email me a code</button>
      </form>
      <form id="code-form" class="hidden" novalidate>
        <p class="si-msg">We sent a 6-digit code to <b id="sent-to"></b>. It works for 10 minutes. No account yet? This makes one.</p>
        <label class="f" for="code">Code</label>
        <input id="code" class="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="000000" required />
        <p class="si-msg" id="code-msg" role="alert" aria-live="polite"></p>
        <button class="si-btn primary" id="verify" type="submit">Sign in</button>
        <div class="si-links"><button type="button" id="change">Use a different email</button><button type="button" id="resend">Send a new code</button></div>
      </form>
      <noscript><p class="si-msg">Turn on JavaScript to sign in with an email code, or use Google or GitHub.</p></noscript>`
    : '';
  const more = o.workos
    ? `<p class="si-foot">Use Microsoft, Apple or a passkey? <a class="si-link" data-start="/auth/start/authkit" href="/auth/start/authkit">More ways to sign in</a></p>`
    : '';
  const continueAs = o.signedInAs
    ? `<div class="si-box">
      <p class="si-as">You’re signed in on this browser as <b>${escapeHtml(o.signedInAs.label)}</b>.</p>
      <form id="continue-form" data-t="${escapeHtml(o.signedInAs.formToken)}"><button class="si-btn primary" id="continue" type="submit">Continue as ${escapeHtml(o.signedInAs.label)}</button></form>
      <p class="si-msg" id="continue-msg" role="alert" aria-live="polite"></p>
      <button class="si-link" type="button" id="other">Use a different account</button>
    </div>`
    : '';
  const choices = `<div class="si-box${o.signedInAs ? ' hidden' : ''}" id="choices">
      ${providers}
      ${email}
      ${o.workos ? keep : ''}
    </div>`;
  // "Continue as": the same JSON + X-Aired-Request call as the email steps.
  const otherScript = o.signedInAs
    ? `document.getElementById("other").addEventListener("click",function(){document.getElementById("choices").classList.remove("hidden");this.parentNode.classList.add("hidden")});
document.getElementById("continue-form").addEventListener("submit",async function(e){e.preventDefault();var b=document.getElementById("continue"),m=document.getElementById("continue-msg");b.disabled=true;m.textContent="";
try{var r=await fetch("/auth/cli/continue",{method:"POST",headers:{"Content-Type":"application/json","X-Aired-Request":"1"},body:JSON.stringify({t:this.getAttribute("data-t")}),credentials:"same-origin"});var j={};try{j=await r.json()}catch(x){}
if(r.ok&&typeof j.redirect==="string"){location.assign(j.redirect);return}m.textContent=j.error||"That didn’t work. Reload the page and try again.";}catch(x){m.textContent="Couldn’t reach aired. Check your connection and try again."}b.disabled=false});`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(copy.title)} · aired</title>
  <meta name="robots" content="noindex" />
  <meta name="referrer" content="no-referrer" />
  <meta name="color-scheme" content="dark" />
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/fonts/fonts.css" />
  <link rel="stylesheet" href="/site.css" />
  <style>${STYLE}</style>
</head>
<body>
<header><div class="wrap"><a class="logo" href="/" aria-label="aired home">${LOGO}aired</a></div></header>
<main class="wrap"><section class="si"><div class="si-card">
  <h1>${escapeHtml(copy.title)}</h1>
  <p class="lede">${escapeHtml(copy.lede)}</p>
  ${err ? `<p class="si-err" role="alert">${escapeHtml(err)}</p>` : ''}
  ${continueAs}
  ${choices}
  ${more}
  <p class="si-foot">Google and GitHub only tell aired your name and email. aired never sees your passwords. <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></p>
</div></section></main>
<script nonce="${o.nonce}">${SCRIPT}${otherScript}</script>
</body>
</html>`;
}

/** Headers for the sign-in page: nonce CSP, no framing, never cached. */
export function signInHeaders(nonce: string): Headers {
  return new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    // No form posts: every step is a same-origin fetch from the nonce'd script.
    'Content-Security-Policy': `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
}

/**
 * aired's sign-in page (GET /auth/login): the step before WorkOS's hosted
 * AuthKit page, which stays the sign-in screen. It says plainly what's
 * happening and why, asks "Keep me signed in?", and has one Sign in button
 * that goes to AuthKit. When the CLI is signing in and this browser already
 * is, it offers "Continue as …" instead, with no second sign-in.
 *
 * Served with a nonce CSP (signInHeaders). The page's script only calls
 * aired's own /auth/cli/continue. No imports, so tests load it directly.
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

/** Under the button: why the next screen is on another address. */
export const WORKOS_NOTE = 'You’ll sign in on WorkOS, the service aired uses to check who you are, then come straight back here.';

/** What a failed sign-in says when it comes back here (?error=…). Unknown codes get the generic line. */
export const ERRORS: Record<string, string> = {
  state: 'That sign-in started in another tab or expired. Try again.',
  expired: 'That sign-in took too long and expired. Try again.',
  cancelled: 'Sign-in was cancelled. Pick a way to sign in when you’re ready.',
  workos_unavailable: 'Sign-in is having trouble right now. Try again in a minute.',
  github_unavailable: 'We couldn’t read your GitHub account. Try again, or sign in another way.',
  sso_confirm_account: 'You already have an aired account with that address. Sign in the way you usually do, then use your company sign-in again to connect it.',
  sso_not_member: 'Your company sign-in worked, but you aren’t in that team yet. Ask an admin to invite you.',
  sso_domain: 'Your company sign-in gave an address outside the team’s verified domains.',
  sso_organization: 'That sign-in came from a different company’s account.',
  sso_seats: 'The team has no free seats. Ask an admin.',
  sso_unknown: 'That team doesn’t use company sign-in.',
  sso_unavailable: 'Company sign-in is having trouble right now. Try again in a minute.',
  sso_expired: 'That company sign-in took too long or was already used. Start it again.',
  sso_state: 'That company sign-in started in another tab or expired. Start it again.',
  sso_cancelled: 'Company sign-in was cancelled.',
  sso_account: 'We couldn’t finish your company sign-in. Try again, or ask an admin.',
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
  error?: string | null;
  nonce: string;
  /** The Sign in link: /auth/start, plus ?t=… when the CLI is signing in (routes/auth-workos.ts). */
  startHref?: string;
  /** CLI sign-in with a website session already here: one click to use it. */
  signedInAs?: { label: string; formToken: string } | null;
};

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
.si-btn:focus-visible, .si-link:focus-visible, .si-keep input:focus-visible { outline: 2px solid var(--aired-ring, #1971c2); outline-offset: 2px; }
.si-btn svg { width: 18px; height: 18px; flex: none; }
.si-btn.primary { background: var(--btn); color: var(--bg); border-color: transparent; }
.si-btn.primary:hover { background: var(--btn-hover); }
.si-btn[disabled] { opacity: .6; cursor: default; }
.si-msg { font-size: 14px; color: var(--text-2); min-height: 1em; }
.si-msg.bad { color: var(--aired-danger, #f87171); }
.si-keep { display: flex; gap: 8px; align-items: center; font-size: 14px; color: var(--text-2); margin-top: 6px; }
.si-keep input { width: 16px; height: 16px; accent-color: var(--mark); }
.si-foot { margin-top: 28px; font-size: 13px; color: var(--text-3); line-height: 1.55; }
.si-foot a { text-decoration: underline; text-underline-offset: 3px; }
.si-link { background: none; border: 0; padding: 0; color: var(--text-2); font: inherit; font-size: 13px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; justify-self: start; }
.si-link:hover { color: var(--text-1); }
.si-as { padding: 14px; border: 1px solid var(--border); border-radius: 10px; font-size: 14px; color: var(--text-2); }
.si-as b { color: var(--text-1); font-weight: 500; word-break: break-all; }
.hidden { display: none !important; }
@media (max-width: 480px) { .si { padding-top: 28px; } .si h1 { font-size: 23px; } }
`;

// "Keep me signed in" unticked adds remember=0 to the Sign in link.
const SCRIPT = `
(function(){
var keep=document.getElementById("keep"),go=document.getElementById("go"),base=go?go.getAttribute("data-href"):"";
function fix(){if(go)go.href=base+(keep&&!keep.checked?(base.indexOf("?")<0?"?":"&")+"remember=0":"")}
if(keep)keep.addEventListener("change",fix);fix();
})();
`;

export function signInPage(o: SignInPageOptions): string {
  const copy = COPY[o.purpose];
  const err = errorMessage(o.error);
  const start = o.startHref ?? '/auth/start';
  const keep = `<label class="si-keep"><input type="checkbox" id="keep" checked /> Keep me signed in on this device</label>`;
  const continueAs = o.signedInAs
    ? `<div class="si-box">
      <p class="si-as">You’re signed in on this browser as <b>${escapeHtml(o.signedInAs.label)}</b>.</p>
      <form id="continue-form" data-t="${escapeHtml(o.signedInAs.formToken)}"><button class="si-btn primary" id="continue" type="submit">Continue as ${escapeHtml(o.signedInAs.label)}</button></form>
      <p class="si-msg" id="continue-msg" role="alert" aria-live="polite"></p>
      <button class="si-link" type="button" id="other">Use a different account</button>
    </div>`
    : '';
  const choices = `<div class="si-box${o.signedInAs ? ' hidden' : ''}" id="choices">
      <a class="si-btn primary" id="go" href="${escapeHtml(start)}" data-href="${escapeHtml(start)}">Sign in</a>
      ${keep}
      <p class="si-foot">${escapeHtml(WORKOS_NOTE)} No account yet? That page makes one.</p>
    </div>`;
  // "Continue as": JSON with X-Aired-Request, which the site-wide CSRF rule wants.
  const otherScript = o.signedInAs
    ? `document.getElementById("other").addEventListener("click",function(){document.getElementById("choices").classList.remove("hidden");this.parentNode.classList.add("hidden")});
document.getElementById("continue-form").addEventListener("submit",async function(e){e.preventDefault();var b=document.getElementById("continue"),m=document.getElementById("continue-msg");b.disabled=true;m.textContent="";
try{var r=await fetch("/auth/cli/continue",{method:"POST",headers:{"Content-Type":"application/json","X-Aired-Request":"1"},body:JSON.stringify({t:this.getAttribute("data-t")}),credentials:"same-origin"});var j={};try{j=await r.json()}catch(x){}
if(r.ok&&typeof j.redirect==="string"){location.assign(j.redirect);return}m.textContent=j.error||"That didn’t work. Reload the page and try again.";}catch(x){m.textContent="Couldn’t reach aired. Check your connection and try again."}b.disabled=false});`
    : '';
  return `<!DOCTYPE html>
<html lang="en" data-theme="daylight">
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
<header class="top"><div class="frame"><a class="logo" href="/" aria-label="aired home">${LOGO}aired</a></div></header>
<main class="wrap"><section class="si"><div class="si-card">
  <h1>${escapeHtml(copy.title)}</h1>
  <p class="lede">${escapeHtml(copy.lede)}</p>
  ${err ? `<p class="si-err" role="alert">${escapeHtml(err)}</p>` : ''}
  ${continueAs}
  ${choices}
  <p class="si-foot"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></p>
</div></section></main>
<script nonce="${o.nonce}">${SCRIPT}${otherScript}</script>
</body>
</html>`;
}

/** Headers for the sign-in page: nonce CSP, no framing, never cached. */
export function signInHeaders(nonce: string): Headers {
  return new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    // No form posts: "Continue as" is a same-origin fetch from the nonce'd script.
    'Content-Security-Policy': `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
}

/**
 * Signing in with an email code (WorkOS Magic Auth) on aired's own page:
 * the limits, the key they're counted under, and the email aired sends
 * when it sends the code itself. Web Crypto only, no imports, so tests load
 * it directly.
 *
 * Nothing here says whether an address has an account: Magic Auth signs in
 * and signs up alike, every address gets the same answer, and the limits
 * are counted before WorkOS is asked anything.
 */

/**
 * Durable limits (D1 rate_limits), on top of WorkOS's own (3 codes a minute
 * per address, 10 sign-in tries a minute per address). Network = the IP,
 * IPv6 by /64. The tight per-address windows are per address and network,
 * so a stranger's network can't keep someone else locked out; the daily
 * per-address caps are the bound on guessing from many networks.
 *
 *   sendNet     codes asked for from one network, any address
 *   sendEmail   codes asked for one address from one network
 *   sendDay     codes asked for one address, from anywhere, per day
 *   verifyNet   tries from one network, any address
 *   verifyEmail tries at one address's code from one network, right or wrong
 *   verifyDay   tries at one address's code from anywhere, per day: at most
 *               60 guesses a day at 1 in 1,000,000 each
 */
export const SIGNIN_LIMITS = {
  sendNet: { limit: 20, windowSeconds: 60 * 60 },
  sendEmail: { limit: 5, windowSeconds: 15 * 60 },
  sendDay: { limit: 30, windowSeconds: 24 * 60 * 60 },
  verifyNet: { limit: 30, windowSeconds: 15 * 60 },
  verifyEmail: { limit: 6, windowSeconds: 15 * 60 },
  verifyDay: { limit: 60, windowSeconds: 24 * 60 * 60 },
} as const;

export const SENT_MESSAGE = 'Check your email for a 6-digit code.';
export const BAD_CODE_MESSAGE = 'That code isn’t right or has expired. Check the email, or send a new code.';
export const SLOW_DOWN_MESSAGE = 'Too many tries. Wait a few minutes and try again.';

const enc = new TextEncoder();

/** The key an address's limits are counted under; the address itself is never stored. */
export async function signInEmailKey(secret: string, email: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`aired-signin-email:v1:${email}`)));
  return [...mac.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lower-cased and trimmed; null unless it looks like one address. */
export function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 3 || e.length > 254) return null;
  return /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(e) ? e : null;
}

/** "123 456" and "123-456" work; null unless it's six digits. */
export function cleanSignInCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 20) return null;
  const digits = raw.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The code email, when aired sends it (MAGIC_AUTH_EMAIL=aired). No links: the code is typed on the open page. */
export function signInCodeEmail(opts: { to: string; code: string; origin: string }): { to: string; subject: string; text: string; html: string } {
  const spaced = `${opts.code.slice(0, 3)} ${opts.code.slice(3)}`;
  const host = opts.origin.replace(/^https?:\/\//, '');
  const text = [
    'Your code to sign in to aired:',
    '',
    `    ${spaced}`,
    '',
    `Type it on the ${host} sign-in page you have open. It works for 10 minutes.`,
    '',
    "If you didn't ask for this, ignore this email. Nobody can sign in with your address without this code.",
    '',
    `aired · ${host}`,
  ].join('\n');
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5">Your code to sign in to aired:</p>
<p style="margin:0 0 16px;font:500 28px/1.2 'SF Mono',Menlo,Consolas,monospace;letter-spacing:4px">${esc(spaced)}</p>
<p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#3f3f46">Type it on the ${esc(host)} sign-in page you have open. It works for 10 minutes.</p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#71717a">If you didn't ask for this, ignore this email. Nobody can sign in with your address without this code.</p>
</div></body></html>`;
  return { to: opts.to, subject: `${spaced} is your aired sign-in code`, text, html };
}

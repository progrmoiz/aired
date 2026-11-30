/**
 * Transactional email: today only the "only these people" code
 * (routes/access.ts). One small interface, picked from the env:
 *
 *   EMAIL_MODE = "log"   Local dev (.dev.vars): the message, code included,
 *                        goes to the console and nowhere else. Refused when
 *                        SITE_ORIGIN is unset (production), so a stray var
 *                        can't put codes in production logs.
 *   ACCESS_EMAIL binding Cloudflare Email Service (wrangler.toml
 *                        [[send_email]]). The default once it's set up.
 *   RESEND_API_KEY       Resend, as a fallback provider.
 *   none of these        Not set up: null. The owner can't turn on
 *                        "only these people" then (the PATCH says so).
 *
 * EMAIL_FROM is the sender, e.g. `aired <access@aired.sh>`; the domain
 * must be onboarded with the provider. No runtime imports, so tests load it.
 */

export type EmailMessage = { to: string; subject: string; text: string; html: string };

export interface EmailSender {
  /** Which provider, for logs. */
  readonly kind: "log" | "cloudflare" | "resend";
  /** Throws when the provider refused the message. */
  send(message: EmailMessage): Promise<void>;
}

/** The Workers send_email binding, as Email Service defines it. */
export type SendEmailBinding = {
  send(message: { to: string; from: string | { email: string; name: string }; subject: string; text?: string; html?: string }): Promise<unknown>;
};

export type EmailEnv = {
  EMAIL_MODE?: string;
  ACCESS_EMAIL?: SendEmailBinding;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  SITE_ORIGIN?: string;
};

const DEFAULT_FROM = "aired <access@aired.sh>";

/** `Name <address>` or a bare address, as the Email Service binding wants it. */
export function parseFrom(from: string): { email: string; name: string } | string {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(from);
  if (m === null) return from.trim();
  return m[1] ? { email: m[2]!, name: m[1].replace(/^"|"$/g, "") } : m[2]!;
}

export function emailSenderFor(env: EmailEnv, fetcher: typeof fetch = fetch): EmailSender | null {
  const from = env.EMAIL_FROM?.trim() || DEFAULT_FROM;
  if (env.EMAIL_MODE === "log") {
    if (!env.SITE_ORIGIN) return null;
    return {
      kind: "log",
      async send(m) {
        console.log(`[email:log] to=${m.to} subject=${JSON.stringify(m.subject)}\n${m.text}`);
      },
    };
  }
  if (env.ACCESS_EMAIL !== undefined) {
    const binding = env.ACCESS_EMAIL;
    return {
      kind: "cloudflare",
      async send(m) {
        await binding.send({ to: m.to, from: parseFrom(from), subject: m.subject, text: m.text, html: m.html });
      },
    };
  }
  if (env.RESEND_API_KEY) {
    const key = env.RESEND_API_KEY;
    return {
      kind: "resend",
      async send(m) {
        const res = await fetcher("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
        });
        if (!res.ok) throw new Error(`resend answered ${res.status}`);
      },
    };
  }
  return null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * The code email. Plain words, no tracking pixels or links to click
 * through: the code is typed on the page the person already has open. The
 * page's title isn't in it, so a forwarded or previewed email says nothing
 * about what's behind the code.
 */
export function accessCodeEmail(opts: { to: string; code: string; pageUrl: string; minutes: number }): EmailMessage {
  const spaced = `${opts.code.slice(0, 3)} ${opts.code.slice(3)}`;
  const text = [
    `Your code to open the page on aired:`,
    ``,
    `    ${spaced}`,
    ``,
    `Type it on the page you have open. It works for ${opts.minutes} minutes, once.`,
    ``,
    `Page: ${opts.pageUrl}`,
    ``,
    `If you didn't ask for this, you can ignore this email. Nobody can open the page with your address without this code.`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5">Your code to open the page on aired:</p>
<p style="margin:0 0 16px;font:500 28px/1.2 'SF Mono',Menlo,Consolas,monospace;letter-spacing:4px">${esc(spaced)}</p>
<p style="margin:0 0 12px;font-size:14px;line-height:1.5;color:#3f3f46">Type it on the page you have open. It works for ${opts.minutes} minutes, once.</p>
<p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#71717a;word-break:break-all">Page: ${esc(opts.pageUrl)}</p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#71717a">If you didn't ask for this, you can ignore this email. Nobody can open the page with your address without this code.</p>
</div></body></html>`;
  return { to: opts.to, subject: `${spaced} is your aired code`, text, html };
}

/** One line, no control or line-break characters, at most `max` long: anything a person typed that goes in a subject. */
function line(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

/**
 * The ownership transfer offer (lib/transfer.ts). Says who it's from (their
 * name and sign-in address), which pages, and what accepting means. The
 * link carries the one-use code after "#", so it never reaches a server log
 * or a Referer; the code is also printed for `aired transfer accept`. The
 * buttons open a page that asks before doing anything, so a mail scanner
 * that follows links can't accept or decline.
 */
export function transferOfferEmail(opts: {
  to: string;
  fromName: string;
  fromEmail: string | null;
  titles: string[];
  count: number;
  link: string;
  code: string;
  days: number;
}): EmailMessage {
  const who = line(opts.fromName, 60) || "An aired user";
  const whoFull = opts.fromEmail ? `${who} (${line(opts.fromEmail, 254)})` : who;
  const what = opts.count === 1 ? "a page" : `${opts.count} pages`;
  const shown = opts.titles.slice(0, 10).map((t) => line(t, 80) || "Untitled page");
  const more = opts.count > shown.length ? opts.count - shown.length : 0;
  const text = [
    `${whoFull} wants to give you ${what} on aired:`,
    ``,
    ...shown.map((t) => `  • ${t}`),
    ...(more > 0 ? [`  • and ${more} more`] : []),
    ``,
    `If you accept, the ${opts.count === 1 ? "page moves" : "pages move"} to your aired account with ${opts.count === 1 ? "its" : "their"} links, views, comments and data. Data sources that used their accounts will ask you to reconnect.`,
    ``,
    `Accept or decline: ${opts.link}`,
    ``,
    `You'll need to sign in to aired with this address (${opts.to}). No account yet? Signing in with it makes one.`,
    `Or, in a terminal: aired transfer accept ${opts.code}`,
    ``,
    `The offer is open for ${opts.days} days. If you don't know ${who}, ignore this email: nothing moves unless you accept.`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const btn = (label: string, href: string, primary: boolean) =>
    `<a href="${esc(href)}" style="display:inline-block;margin:0 8px 8px 0;padding:10px 18px;border-radius:8px;font-size:14px;font-weight:500;text-decoration:none;${primary ? "background:#18181b;color:#ffffff" : "background:#ffffff;color:#18181b;border:1px solid #d4d4d8"}">${esc(label)}</a>`;
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5"><b>${esc(who)}</b>${opts.fromEmail ? ` (${esc(line(opts.fromEmail, 254))})` : ""} wants to give you ${esc(what)} on aired:</p>
<ul style="margin:0 0 16px;padding-left:20px;font-size:14px;line-height:1.6;color:#3f3f46">${shown.map((t) => `<li>${esc(t)}</li>`).join("")}${more > 0 ? `<li>and ${more} more</li>` : ""}</ul>
<p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#3f3f46">If you accept, the ${opts.count === 1 ? "page moves" : "pages move"} to your aired account with ${opts.count === 1 ? "its" : "their"} links, views, comments and data. Data sources that used their accounts will ask you to reconnect.</p>
<p style="margin:0 0 8px">${btn("Accept", `${opts.link.split("#")[0]}#${opts.code}.accept`, true)}${btn("Decline", `${opts.link.split("#")[0]}#${opts.code}.decline`, false)}</p>
<p style="margin:8px 0 12px;font-size:13px;line-height:1.5;color:#71717a">You'll need to sign in to aired with ${esc(opts.to)}. No account yet? Signing in with it makes one. Or run <code style="font:12px 'SF Mono',Menlo,Consolas,monospace;word-break:break-all">aired transfer accept ${esc(opts.code)}</code></p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#71717a">The offer is open for ${opts.days} days. If you don't know ${esc(who)}, ignore this email: nothing moves unless you accept.</p>
</div></body></html>`;
  return { to: opts.to, subject: line(`${who} wants to give you ${what} on aired`, 120), text, html };
}

/** To the sender, once the recipient decided. Names only what the sender typed (the address) and counts. */
export function transferDecidedEmail(opts: { to: string; recipient: string; accepted: boolean; moved: number; count: number; dashboard: string }): EmailMessage {
  const what = opts.count === 1 ? "page" : `${opts.count} pages`;
  const head = opts.accepted
    ? `${opts.recipient} accepted your ${what}.${opts.moved < opts.count ? ` ${opts.moved} of ${opts.count} moved; the rest had been deleted or had expired.` : ""} ${opts.moved === 1 ? "It's" : "They're"} in their account now and no longer in yours.`
    : `${opts.recipient} declined your ${what}. ${opts.count === 1 ? "It stays" : "They stay"} in your account.`;
  const text = [head, ``, `Your pages: ${opts.dashboard}`, ``, `aired · aired.sh`].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.5">${esc(head)}</p>
<p style="margin:0;font-size:13px;color:#71717a"><a href="${esc(opts.dashboard)}" style="color:#18181b">Your pages</a></p>
</div></body></html>`;
  return { to: opts.to, subject: line(opts.accepted ? `Transfer accepted by ${opts.recipient}` : `Transfer declined by ${opts.recipient}`, 120), text, html };
}

/**
 * To the owner, when an offer of their pages was made from an API key, the
 * CLI or a connected app rather than the website: a leaked key or an agent
 * acting on something it read could give pages away, and the owner has 7
 * days to cancel. Names only what the owner needs: the address, the count
 * and where to cancel.
 */
export function transferMadeEmail(opts: { to: string; recipient: string; count: number; via: string; dashboard: string }): EmailMessage {
  const what = opts.count === 1 ? "a page" : `${opts.count} pages`;
  const text = [
    `An offer to give ${what} from your aired account to ${opts.recipient} was just made with ${opts.via}.`,
    ``,
    `Nothing moves until they accept. If this wasn't you, cancel it now: ${opts.dashboard} (Pages → Transfer → Open offers), or run: aired transfer list, then aired transfer cancel <offer>. Then revoke the API key or app that made it.`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5">An offer to give ${esc(what)} from your aired account to <b>${esc(line(opts.recipient, 254))}</b> was just made with ${esc(opts.via)}.</p>
<p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#3f3f46">Nothing moves until they accept. If this wasn't you, <a href="${esc(opts.dashboard)}" style="color:#18181b">cancel it now</a> (Pages → Transfer → Open offers), then revoke the API key or app that made it.</p>
</div></body></html>`;
  return { to: opts.to, subject: line(`You offered ${what} to ${opts.recipient}`, 120), text, html };
}

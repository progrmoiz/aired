/**
 * The owner's alert when someone accepts a page (lib/closing.ts), sent
 * through the same email channel as open alerts (lib/email-sender.ts) to
 * the owner's account email only. Plain words, one dashboard link, no
 * images or tracking. The viewer's name and email are escaped in the HTML
 * and made one line in the subject and text.
 *
 * No runtime imports, so tests load it directly.
 */

import type { EmailMessage } from "./email-sender.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** One line: no control or direction-changing characters, at most `max` characters. */
const line = (s: string, max: number) => {
  const one = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(one).length > max ? Array.from(one).slice(0, max - 1).join("") + "…" : one;
};

export function acceptanceAlertEmail(opts: {
  to: string;
  pageTitle: string;
  pageUrl: string;
  dashboardUrl: string;
  name: string;
  email: string;
  acceptedAt: string;
  count: number;
  signers: number;
}): EmailMessage {
  const name = line(opts.name, 100);
  const who = `${name} (${line(opts.email, 254)})`;
  const title = line(opts.pageTitle, 120) || "your page";
  const progress = opts.signers > 1 ? ` That's ${opts.count} of ${opts.signers}.` : "";
  const text = [
    `${who} accepted "${title}" on ${opts.acceptedAt}.${progress}`,
    ``,
    `Page: ${opts.pageUrl}`,
    `Acceptance record and receipt: ${opts.dashboardUrl}`,
    ``,
    `This is an acceptance record, not a legal e-signature: aired didn't check who they are.`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5"><b>${esc(who)}</b> accepted <b>${esc(title)}</b> on ${esc(opts.acceptedAt)}.${esc(progress)}</p>
<p style="margin:0 0 16px;font-size:14px;line-height:1.5"><a href="${esc(opts.dashboardUrl)}" style="color:#18181b">See the acceptance record and receipt</a></p>
<p style="margin:0;font-size:12px;color:#71717a">An acceptance record, not a legal e-signature: aired didn't check who they are.</p>
</div></body></html>`;
  return { to: opts.to, subject: line(`${name} accepted ${title}`, 120), text, html };
}

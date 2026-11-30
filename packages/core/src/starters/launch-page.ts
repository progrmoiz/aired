export const LAUNCH_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tally · Invoices that chase themselves</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; line-height: 1.15; margin: 0; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 0 20px; }
  .nav { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 20px 0; }
  .logo { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 18px; text-decoration: none; }
  .logo i { width: 26px; height: 26px; border-radius: var(--r); background: var(--accent); display: block; }
  .btn { display: inline-block; text-decoration: none; font-weight: 600; padding: 12px 20px; border-radius: var(--r); border: 1px solid var(--line); white-space: nowrap; }
  .btn.primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
  .btn.small { padding: 8px 14px; font-size: 14px; }
  .hero { text-align: center; padding: clamp(48px, 10vw, 112px) 0 64px; }
  .pill { display: inline-block; font-size: 13px; font-weight: 600; border: 1px solid var(--line); background: var(--soft); border-radius: 999px; padding: 4px 12px; color: var(--muted); }
  .pill b { color: var(--accent); }
  h1 { font-size: clamp(40px, 8vw, 76px); font-weight: 700; letter-spacing: -0.04em; line-height: 1.02; margin: 20px auto 20px; max-width: 12em; }
  .lede { font-size: clamp(18px, 2.4vw, 21px); color: var(--muted); max-width: 32em; margin: 0 auto 32px; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; }
  .fine { font-size: 14px; color: var(--muted); margin-top: 16px; }
  section { padding: 72px 0; border-top: 1px solid var(--line); }
  .head { text-align: center; max-width: 36em; margin: 0 auto 40px; }
  h2 { font-size: clamp(28px, 4.5vw, 40px); font-weight: 700; letter-spacing: -0.03em; }
  .head p { color: var(--muted); margin: 12px 0 0; font-size: 18px; }
  .features { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
  .feature { padding: 24px; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); }
  .feature svg { width: 28px; height: 28px; color: var(--accent); }
  .feature h3 { font-size: 18px; margin: 14px 0 6px; }
  .feature p { margin: 0; color: var(--muted); }
  .steps { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 24px; counter-reset: s; }
  .steps li { counter-increment: s; }
  .steps li::before { content: counter(s); display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; background: var(--accent); color: var(--on-accent); font-weight: 700; margin-bottom: 14px; }
  .steps h3 { font-size: 19px; margin-bottom: 6px; }
  .steps p { margin: 0; color: var(--muted); }
  figure { margin: 0 auto; max-width: 760px; text-align: center; }
  blockquote { margin: 0; font-size: clamp(22px, 3.4vw, 30px); line-height: 1.35; letter-spacing: -0.015em; font-weight: 500; }
  figcaption { margin-top: 20px; color: var(--muted); display: flex; gap: 12px; align-items: center; justify-content: center; }
  .avatar { width: 40px; height: 40px; border-radius: 50%; background: var(--soft); border: 1px solid var(--line); display: grid; place-items: center; font-weight: 700; color: var(--text); font-size: 14px; }
  .plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; max-width: 760px; margin: 0 auto; }
  .plan { padding: 28px; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); display: flex; flex-direction: column; gap: 12px; }
  .plan.best { border: 2px solid var(--accent); }
  .plan h3 { font-size: 18px; }
  .price { font-size: 40px; font-weight: 700; letter-spacing: -0.03em; }
  .price small { font-size: 15px; font-weight: 400; color: var(--muted); letter-spacing: 0; }
  .plan ul { margin: 0; padding-left: 1.2em; color: var(--muted); flex: 1; }
  .center { text-align: center; margin-top: 24px; }
  .faq { max-width: 720px; margin: 0 auto; }
  details { border-bottom: 1px solid var(--line); }
  summary { cursor: pointer; padding: 18px 0; font-weight: 600; font-size: 17px; list-style: none; display: flex; justify-content: space-between; gap: 16px; }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: "+"; color: var(--muted); font-size: 22px; line-height: 1; }
  details[open] summary::after { content: "−"; }
  details p { margin: 0 0 18px; color: var(--muted); }
  footer { border-top: 1px solid var(--line); padding: 32px 0 48px; color: var(--muted); font-size: 14px; }
  footer .wrap { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
  footer nav { display: flex; gap: 16px; flex-wrap: wrap; }
</style>
</head>
<body>
<header class="wrap nav">
  <a class="logo" href="#top" aria-label="Tally home"><i aria-hidden="true"></i>Tally</a>
  <a class="btn small primary" href="#pricing">Get early access</a>
</header>

<main id="top">
  <div class="wrap hero">
    <span class="pill"><b>New</b> · Launching 9 December 2026</span>
    <h1>Invoices that chase themselves</h1>
    <p class="lede">Tally sends the invoice, reminds the client and tells you the moment it's paid. You stop writing awkward follow-up emails.</p>
    <div class="actions">
      <a class="btn primary" href="mailto:hello@example.com?subject=Tally%20early%20access">Get early access</a>
      <a class="btn" href="#how">See how it works</a>
    </div>
    <p class="fine">Free for your first 10 invoices. No card needed.</p>
  </div>

  <section>
    <div class="wrap">
      <div class="head"><h2>Everything you need to get paid</h2><p>Built for freelancers and small studios who'd rather do the work than chase it.</p></div>
      <div class="features">
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2h9l5 5v15H6z"/><path d="M14 2v6h6"/></svg><h3>Invoices in a minute</h3><p>Pick a client, add the work, send. Your logo and terms are filled in.</p></div>
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><h3>Polite reminders</h3><p>Friendly nudges before and after the due date, in your voice.</p></div>
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg><h3>Pay in one click</h3><p>Clients pay by card or bank transfer straight from the invoice.</p></div>
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/></svg><h3>See what's owed</h3><p>One screen shows what's paid, due and late across every client.</p></div>
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h16v16H4z"/><path d="M4 9h16M9 4v16"/></svg><h3>Works with your books</h3><p>Exports a tidy file your accountant can open.</p></div>
        <div class="feature"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6z"/></svg><h3>Private by default</h3><p>Only you and your client see an invoice. No ads, ever.</p></div>
      </div>
    </div>
  </section>

  <section id="how">
    <div class="wrap">
      <div class="head"><h2>How it works</h2><p>Set it up once. Tally does the rest.</p></div>
      <ol class="steps">
        <li><h3>Add your client</h3><p>Name and email. That's all Tally needs.</p></li>
        <li><h3>Send the invoice</h3><p>Choose a due date and how firm the reminders should be.</p></li>
        <li><h3>Get paid</h3><p>You get a note when the money arrives. Nothing else to do.</p></li>
      </ol>
    </div>
  </section>

  <section>
    <div class="wrap">
      <figure>
        <blockquote>“I used to spend Friday afternoons chasing invoices. Last month every client paid on time and I didn't send a single reminder myself.”</blockquote>
        <figcaption><span class="avatar" aria-hidden="true">MP</span><span>Morgan Park, illustrator (sample quote)</span></figcaption>
      </figure>
    </div>
  </section>

  <section id="pricing">
    <div class="wrap">
      <div class="head"><h2>Simple pricing</h2><p>Start free. Upgrade when you're sending more.</p></div>
      <div class="plans">
        <div class="plan"><h3>Starter</h3><div class="price">$0</div><ul><li>10 invoices a month</li><li>Email reminders</li></ul><a class="btn" href="mailto:hello@example.com?subject=Tally%20Starter">Start free</a></div>
        <div class="plan best"><h3>Pro</h3><div class="price">$9 <small>a month</small></div><ul><li>Unlimited invoices</li><li>Card and bank payments</li><li>Your own branding</li></ul><a class="btn primary" href="mailto:hello@example.com?subject=Tally%20Pro">Get early access</a></div>
      </div>
      <p class="center"><a href="https://example.com/pricing">Compare all plans</a></p>
    </div>
  </section>

  <section>
    <div class="wrap faq">
      <div class="head"><h2>Questions</h2></div>
      <details><summary>Do my clients need an account?</summary><p>No. They get a link by email and can pay without signing up.</p></details>
      <details><summary>Can I change the reminder emails?</summary><p>Yes. Edit the wording, the timing, or turn them off for a client.</p></details>
      <details><summary>What happens after the free 10 invoices?</summary><p>Nothing breaks. We'll ask if you'd like to upgrade, and you can wait until next month instead.</p></details>
      <details><summary>Can I cancel any time?</summary><p>Yes, from your settings, in two clicks. Your invoices stay yours to download.</p></details>
    </div>
  </section>
</main>

<footer>
  <div class="wrap">
    <span>© 2026 Tally. A sample product.</span>
    <nav aria-label="Footer"><a href="https://example.com/privacy">Privacy</a><a href="https://example.com/terms">Terms</a><a href="mailto:hello@example.com">Contact</a></nav>
  </div>
</footer>
</body>
</html>
`;

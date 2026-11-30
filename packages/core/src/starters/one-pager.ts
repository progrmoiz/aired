export const ONE_PAGER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay · one-pager</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; line-height: 1.15; }
  main { max-width: 860px; margin: 0 auto; padding: 40px 20px 96px; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; margin-bottom: 56px; }
  .brand svg { width: 32px; height: 32px; }
  .eyebrow { display: inline-block; font-size: 13px; font-weight: 600; color: var(--accent); background: var(--soft); border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; margin: 0; }
  h1 { font-size: clamp(36px, 7vw, 60px); font-weight: 650; letter-spacing: -0.035em; line-height: 1.04; margin: 18px 0 18px; max-width: 14em; }
  .lede { font-size: clamp(18px, 2.4vw, 21px); color: var(--muted); margin: 0 0 28px; max-width: 34em; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; }
  .btn { display: inline-block; text-decoration: none; font-weight: 600; padding: 12px 20px; border-radius: var(--r); border: 1px solid var(--line); }
  .btn.primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
  .numbers { display: grid; grid-template-columns: repeat(3, 1fr); margin: 64px 0 0; padding: 0; list-style: none; border: 1px solid var(--line); border-radius: calc(var(--r) * 2); overflow: hidden; }
  .numbers li { padding: 24px; text-align: center; }
  .numbers li + li { border-left: 1px solid var(--line); }
  .numbers b { display: block; font-size: clamp(32px, 5vw, 44px); font-weight: 650; letter-spacing: -0.03em; color: var(--accent); line-height: 1.1; }
  .numbers span { color: var(--muted); font-size: 14px; }
  h2 { font-size: 26px; margin: 72px 0 8px; }
  .sub { color: var(--muted); margin: 0 0 24px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
  .card { border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 22px; background: var(--soft); }
  .card svg { width: 28px; height: 28px; color: var(--accent); }
  .card h3 { font-size: 17px; margin: 12px 0 4px; letter-spacing: -0.01em; }
  .card p { margin: 0; color: var(--muted); font-size: 15px; }
  .who { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; list-style: none; padding: 0; margin: 0; }
  .who li { display: flex; gap: 12px; align-items: flex-start; padding: 16px 0; border-top: 1px solid var(--line); }
  .who svg { flex: none; width: 20px; height: 20px; color: var(--accent); margin-top: 3px; }
  .who b { display: block; }
  .who span { color: var(--muted); font-size: 15px; }
  blockquote { margin: 72px 0 0; padding: 0 0 0 24px; border-left: 3px solid var(--accent); font-size: clamp(20px, 3vw, 24px); line-height: 1.45; letter-spacing: -0.01em; }
  blockquote p { margin: 0 0 10px; }
  cite { font-style: normal; font-size: 15px; color: var(--muted); }
  .cta { margin-top: 72px; padding: clamp(28px, 5vw, 44px); border-radius: calc(var(--r) * 2); background: var(--accent); color: var(--on-accent); display: flex; flex-wrap: wrap; gap: 20px; align-items: center; justify-content: space-between; }
  .cta h2 { margin: 0 0 4px; font-size: 26px; }
  .cta p { margin: 0; opacity: 0.9; }
  .cta .btn { background: var(--on-accent); color: var(--accent); border-color: var(--on-accent); }
  .cta :focus-visible { outline-color: var(--on-accent); }
  @media (max-width: 560px) { .numbers li { padding: 18px 6px; } .numbers b { font-size: 28px; } .numbers span { font-size: 13px; display: block; line-height: 1.3; } }
</style>
</head>
<body>
<main>
  <div class="brand">
    <svg viewBox="0 0 32 32" role="img" aria-label="Relay logo"><rect width="32" height="32" rx="8" fill="currentColor" opacity="0.12"/><path d="M9 22V10h7a4 4 0 0 1 0 8h-7m7 0 5 4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    Relay
  </div>

  <p class="eyebrow">Product one-pager</p>
  <h1>Feedback on any page, in one place</h1>
  <p class="lede">Send a link. Your client comments right on the page. You see every note, in order, with the version it was about.</p>
  <div class="actions">
    <a class="btn primary" href="mailto:hello@example.com?subject=Relay%20walkthrough">Book a 15-minute walkthrough</a>
    <a class="btn" href="https://example.com">See how it works</a>
  </div>

  <ul class="numbers">
    <li><b>3×</b><span>faster sign-off</span></li>
    <li><b>41%</b><span>fewer emails</span></li>
    <li><b>2 min</b><span>to set up</span></li>
  </ul>

  <h2>What it does</h2>
  <p class="sub">Everything a client review needs, nothing it doesn't.</p>
  <div class="cards">
    <div class="card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>
      <h3>Comments on the page</h3><p>Click anywhere, leave a note. Clients don't need an account.</p>
    </div>
    <div class="card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="m3 13 9 5 9-5"/></svg>
      <h3>Every version kept</h3><p>Notes stay with the version they were about, so nothing gets mixed up.</p>
    </div>
    <div class="card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h16v12H15l-3 4-3-4H4z"/></svg>
      <h3>One inbox</h3><p>All feedback from every client, sorted and searchable.</p>
    </div>
  </div>

  <h2>Who it's for</h2>
  <p class="sub">Teams who send work to clients and wait for answers.</p>
  <ul class="who">
    <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><div><b>Agencies</b><span>Get sign-off from several people at once.</span></div></li>
    <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><div><b>Freelancers</b><span>Look organised without extra tools.</span></div></li>
    <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><div><b>In-house teams</b><span>Collect notes from the whole company.</span></div></li>
  </ul>

  <blockquote>
    <p>“We used to lose a week to email ping-pong on every launch. Now the client clicks the link and we're done by Friday.”</p>
    <cite>Producer at a design agency, sample quote</cite>
  </blockquote>

  <div class="cta">
    <div><h2>Free for three projects</h2><p>$12 a month for unlimited projects. No card to start.</p></div>
    <a class="btn" href="mailto:hello@example.com?subject=Relay">Get in touch</a>
  </div>
</main>
</body>
</html>
`;

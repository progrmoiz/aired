export const PROPOSAL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Proposal · Website redesign for Acme Co</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); font-weight: 600; letter-spacing: -0.02em; line-height: 1.2; }
  main { max-width: 820px; margin: 0 auto; padding: 56px 20px 96px; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .cover { border-bottom: 1px solid var(--line); padding-bottom: 32px; }
  .eyebrow { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0; }
  h1 { font-size: clamp(32px, 6vw, 48px); margin: 10px 0 24px; }
  .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 16px; margin: 0; }
  .meta dt { font-size: 13px; color: var(--muted); }
  .meta dd { margin: 2px 0 0; font-weight: 500; }
  h2 { font-size: 24px; margin: 56px 0 12px; }
  h3 { font-size: 17px; margin: 0 0 4px; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); }
  blockquote { margin: 0 0 16px; padding: 16px 20px; border-left: 3px solid var(--accent); background: var(--soft); border-radius: 0 var(--r) var(--r) 0; font-size: 18px; }
  ul, ol { padding-left: 1.2em; margin: 0 0 12px; }
  li { margin: 4px 0; }
  .phases { list-style: none; padding: 0; display: grid; gap: 12px; }
  .phases li { display: grid; grid-template-columns: 110px 1fr; gap: 16px; padding: 16px; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); margin: 0; }
  .when { font-size: 13px; font-weight: 600; color: var(--accent); }
  .phases p { margin: 0; color: var(--muted); }
  .timeline { margin: 20px 0 0; display: grid; gap: 6px; }
  .track { display: grid; grid-template-columns: repeat(8, 1fr); gap: 4px; align-items: center; }
  .track span { grid-column: var(--from) / var(--to); background: var(--accent); color: var(--on-accent); border-radius: var(--r); font-size: 12px; padding: 4px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .weeks { display: grid; grid-template-columns: repeat(8, 1fr); font-size: 12px; color: var(--muted); }
  .checks { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 24px; }
  .checks li { padding-left: 28px; position: relative; }
  .checks li::before { content: ""; position: absolute; left: 4px; top: 7px; width: 12px; height: 7px; border-left: 2px solid var(--accent); border-bottom: 2px solid var(--accent); transform: rotate(-45deg); }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); }
  table { width: 100%; border-collapse: collapse; font-size: 15px; min-width: 520px; }
  caption { text-align: left; padding: 12px 16px; color: var(--muted); font-size: 14px; }
  th, td { padding: 12px 16px; border-top: 1px solid var(--line); text-align: left; vertical-align: top; }
  thead th { font-size: 15px; }
  tbody th { font-weight: 500; color: var(--muted); }
  .rec { background: var(--soft); }
  .badge { display: inline-block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; background: var(--accent); color: var(--on-accent); border-radius: 999px; padding: 2px 8px; margin-top: 4px; }
  .price { font-size: 22px; font-weight: 600; color: var(--text); }
  .sign { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin-top: 20px; }
  .box { border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 20px; }
  .line { border-bottom: 1px solid var(--muted); height: 32px; margin-bottom: 4px; }
  .box small { display: block; color: var(--muted); margin-bottom: 12px; }
  .cta { display: inline-block; margin-top: 8px; background: var(--accent); color: var(--on-accent); text-decoration: none; font-weight: 600; padding: 12px 18px; border-radius: var(--r); }
  @media (max-width: 560px) { .phases li { grid-template-columns: 1fr; gap: 4px; } .track span { font-size: 11px; padding: 3px 6px; } table { min-width: 0; font-size: 13px; } th, td, thead th { padding: 10px 4px; font-size: 13px; } caption { padding: 10px 8px; } .price { font-size: 16px; } .badge { font-size: 10px; padding: 2px 6px; letter-spacing: 0; text-transform: none; } }
  @media print { body { background: #fff; color: #000; } .cta { display: none; } h2 { break-after: avoid; } .phases li, .box, .table-wrap { break-inside: avoid; } }
</style>
</head>
<body>
<main>
  <header class="cover">
    <p class="eyebrow">Proposal</p>
    <h1>A faster, clearer website for Acme Co</h1>
    <dl class="meta">
      <div><dt>Prepared for</dt><dd>Jordan Lee, Acme Co</dd></div>
      <div><dt>Prepared by</dt><dd>Northwind Studio</dd></div>
      <div><dt>Date</dt><dd>1 December 2026</dd></div>
      <div><dt>Valid until</dt><dd>31 December 2026</dd></div>
    </dl>
  </header>

  <h2>What you told us</h2>
  <blockquote>“People land on the site, can't tell what we sell, and call us instead. Our team spends half the day answering the same three questions.”</blockquote>
  <ul>
    <li>The site is slow on phones, where most visitors are.</li>
    <li>Updating a page needs a developer, so nothing changes.</li>
    <li>You want more enquiries from the site, not more traffic.</li>
  </ul>

  <h2>Our approach</h2>
  <p class="muted">Eight weeks, in four steps. You see real work at the end of every step.</p>
  <ol class="phases">
    <li><span class="when">Weeks 1–2</span><div><h3>Listen</h3><p>Interview five customers, review the analytics and agree what the site has to do.</p></div></li>
    <li><span class="when">Weeks 3–4</span><div><h3>Design</h3><p>Page layouts for the home, product and contact pages, tested with real visitors.</p></div></li>
    <li><span class="when">Weeks 5–7</span><div><h3>Build</h3><p>A fast site your team can edit, with your content moved across.</p></div></li>
    <li><span class="when">Week 8</span><div><h3>Launch</h3><p>Go live, train your team and fix anything that comes up in the first weeks.</p></div></li>
  </ol>
  <div class="timeline" role="img" aria-label="Timeline: Listen weeks 1 to 2, Design weeks 3 to 4, Build weeks 5 to 7, Launch week 8">
    <div class="weeks" aria-hidden="true"><span>W1</span><span>W2</span><span>W3</span><span>W4</span><span>W5</span><span>W6</span><span>W7</span><span>W8</span></div>
    <div class="track" aria-hidden="true"><span style="--from:1;--to:3">Listen</span></div>
    <div class="track" aria-hidden="true"><span style="--from:3;--to:5">Design</span></div>
    <div class="track" aria-hidden="true"><span style="--from:5;--to:8">Build</span></div>
    <div class="track" aria-hidden="true"><span style="--from:8;--to:9">Launch</span></div>
  </div>

  <h2>What you get</h2>
  <ul class="checks">
    <li>A research summary with the top five fixes</li>
    <li>Designs for every page, desktop and phone</li>
    <li>A finished website on your own hosting</li>
    <li>An editing guide and a one-hour training call</li>
    <li>Your old links redirected, so search rankings carry over</li>
    <li>30 days of fixes after launch</li>
  </ul>

  <h2>Pricing</h2>
  <div class="table-wrap">
    <table>
      <caption>Three options. All prices exclude tax.</caption>
      <thead>
        <tr><th scope="col"><span class="muted">Package</span></th><th scope="col">Essentials</th><th scope="col" class="rec">Standard<br><span class="badge">Recommended</span></th><th scope="col">Complete</th></tr>
      </thead>
      <tbody>
        <tr><th scope="row">Price</th><td><span class="price">$6,500</span></td><td class="rec"><span class="price">$9,800</span></td><td><span class="price">$14,500</span></td></tr>
        <tr><th scope="row">Pages designed</th><td>Up to 5</td><td class="rec">Up to 12</td><td>Up to 25</td></tr>
        <tr><th scope="row">Customer research</th><td>No</td><td class="rec">Yes</td><td>Yes</td></tr>
        <tr><th scope="row">Copywriting</th><td>No</td><td class="rec">Key pages</td><td>Every page</td></tr>
        <tr><th scope="row">Support after launch</th><td>14 days</td><td class="rec">30 days</td><td>90 days</td></tr>
        <tr><th scope="row">Timeline</th><td>5 weeks</td><td class="rec">8 weeks</td><td>12 weeks</td></tr>
      </tbody>
    </table>
  </div>

  <h2>Terms</h2>
  <ul>
    <li>50% to start, 50% at launch. Invoices are due within 14 days.</li>
    <li>Two rounds of changes on each design. More are billed at $95 an hour.</li>
    <li>You own everything we make once the final invoice is paid.</li>
    <li>Either side can pause with two weeks' notice; you pay for work done.</li>
  </ul>

  <h2>Next step</h2>
  <p>Reply with the package you'd like and we'll send the agreement. We can start the week of 4 January.</p>
  <a class="cta" href="mailto:hello@northwind.example?subject=Acme%20Co%20proposal">Reply to accept</a>
  <div class="sign">
    <div class="box"><h3>For Acme Co</h3><small>Name, signature and date</small><div class="line"></div><div class="line"></div><div class="line"></div></div>
    <div class="box"><h3>For Northwind Studio</h3><small>Name, signature and date</small><div class="line"></div><div class="line"></div><div class="line"></div></div>
  </div>
</main>
</body>
</html>
`;

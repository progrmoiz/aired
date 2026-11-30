export const CASE_STUDY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Case study · How Acme Co doubled online orders</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 17px/1.65 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; line-height: 1.15; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .wrap { max-width: 1000px; margin: 0 auto; padding: 0 20px; }
  .narrow > * { max-width: 720px; }
  header { padding: 64px 0 40px; }
  .tags { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 20px; padding: 0; list-style: none; }
  .tags li { font-size: 13px; font-weight: 600; border: 1px solid var(--line); border-radius: 999px; padding: 3px 12px; color: var(--muted); }
  .tags li:first-child { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  h1 { font-size: clamp(34px, 6.5vw, 58px); letter-spacing: -0.035em; line-height: 1.04; margin: 0 0 18px; max-width: 15em; }
  .lede { font-size: clamp(18px, 2.4vw, 21px); color: var(--muted); max-width: 36em; margin: 0; }
  .facts { display: flex; flex-wrap: wrap; gap: 8px 32px; margin: 28px 0 0; }
  .facts div { display: flex; flex-direction: column; }
  .facts dt { font-size: 13px; color: var(--muted); }
  .facts dd { margin: 0; font-weight: 600; }
  .band { background: var(--accent); color: var(--on-accent); }
  .results { display: grid; grid-template-columns: repeat(3, 1fr); list-style: none; margin: 0; padding: 40px 0; }
  .results li { padding: 8px 24px; text-align: center; }
  .results li + li { border-left: 1px solid color-mix(in srgb, var(--on-accent) 30%, transparent); }
  .results b { display: block; font-size: clamp(40px, 7vw, 64px); font-weight: 700; letter-spacing: -0.04em; line-height: 1.05; }
  .results span { font-size: 15px; opacity: 0.9; }
  section { padding: 64px 0 0; }
  .label { font-size: 13px; text-transform: uppercase; letter-spacing: 0.1em; font-weight: 600; color: var(--accent); margin: 0 0 8px; }
  h2 { font-size: clamp(26px, 4vw, 34px); margin: 0 0 16px; }
  p { margin: 0 0 16px; }
  ul { padding-left: 1.2em; }
  li { margin: 6px 0; }
  .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; list-style: none; padding: 0; margin: 24px 0 0; }
  .steps li { border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 20px; background: var(--soft); margin: 0; }
  .steps b { display: block; margin-bottom: 4px; }
  .steps span { color: var(--muted); font-size: 15px; }
  blockquote { margin: 32px 0; padding: 28px 32px; background: var(--soft); border-radius: calc(var(--r) * 2); border-left: 4px solid var(--accent); }
  blockquote p { font-size: clamp(21px, 3vw, 26px); line-height: 1.4; letter-spacing: -0.01em; font-weight: 500; margin: 0 0 14px; }
  cite { font-style: normal; color: var(--muted); font-size: 15px; }
  .timeline { list-style: none; padding: 0; margin: 24px 0 0; border-left: 2px solid var(--line); }
  .timeline li { position: relative; padding: 0 0 24px 28px; margin: 0; }
  .timeline li::before { content: ""; position: absolute; left: -8px; top: 6px; width: 14px; height: 14px; border-radius: 50%; background: var(--bg); border: 3px solid var(--accent); }
  .timeline time { display: block; font-size: 14px; font-weight: 600; color: var(--accent); }
  .timeline span { color: var(--muted); }
  .cta { margin: 72px 0 96px; padding: clamp(28px, 5vw, 48px); border: 1px solid var(--line); border-radius: calc(var(--r) * 2); display: flex; flex-wrap: wrap; gap: 20px; justify-content: space-between; align-items: center; }
  .cta h2 { margin: 0 0 4px; }
  .cta p { margin: 0; color: var(--muted); }
  .btn { display: inline-block; text-decoration: none; font-weight: 600; padding: 12px 20px; border-radius: var(--r); background: var(--accent); color: var(--on-accent); }
  @media (max-width: 600px) { .results { grid-template-columns: 1fr; padding: 24px 0; } .results li + li { border-left: 0; border-top: 1px solid color-mix(in srgb, var(--on-accent) 30%, transparent); } .results li { padding: 16px; } }
</style>
</head>
<body>
<header class="wrap">
  <ul class="tags" aria-label="Tags"><li>Case study</li><li>Retail</li><li>E-commerce</li></ul>
  <h1>How Acme Co doubled online orders in six months</h1>
  <p class="lede">A family-run homeware shop with a slow, hard-to-use website. Northwind Studio rebuilt the shop around how customers actually buy.</p>
  <dl class="facts">
    <div><dt>Client</dt><dd>Acme Co</dd></div>
    <div><dt>Industry</dt><dd>Retail, homeware</dd></div>
    <div><dt>Team size</dt><dd>12 people</dd></div>
    <div><dt>Project</dt><dd>March to August 2026</dd></div>
  </dl>
</header>

<div class="band">
  <ul class="wrap results" aria-label="Results">
    <li><b>2.1×</b><span>online orders</span></li>
    <li><b>−48%</b><span>page load time</span></li>
    <li><b>+35%</b><span>average order value</span></li>
  </ul>
</div>

<main class="wrap narrow">
  <section>
    <p class="label">The challenge</p>
    <h2>A good shop hidden behind a slow website</h2>
    <p>Acme Co had loyal in-store customers, but online sales had been flat for two years. Pages took six seconds to load on a phone, checkout had five steps, and the team couldn't update products without help.</p>
    <ul>
      <li>Seven in ten visitors left before seeing a product</li>
      <li>Half of all carts were abandoned at the shipping step</li>
      <li>New stock took a week to appear online</li>
    </ul>
  </section>

  <section>
    <p class="label">The solution</p>
    <h2>Rebuilt around how people really shop</h2>
    <p>We watched twelve customers shop on their phones, then redesigned the site around what slowed them down.</p>
    <ol class="steps">
      <li><b>Faster pages</b><span>Lighter images and a new theme cut load time in half.</span></li>
      <li><b>Two-step checkout</b><span>Shipping costs shown up front, guest checkout by default.</span></li>
      <li><b>Easy updates</b><span>The team now adds products in minutes, not days.</span></li>
    </ol>
  </section>

  <section>
    <p class="label">The results</p>
    <h2>More orders, bigger baskets</h2>
    <p>Within six months online orders had more than doubled, and customers were spending more each time. The team now spends its time on new products instead of fixing the website.</p>
    <blockquote>
      <p>“For the first time, the website feels like our shop. Customers tell us it's easier to order online than to come in.”</p>
      <cite>Jordan Lee, Owner, Acme Co (sample quote)</cite>
    </blockquote>
  </section>

  <section>
    <p class="label">Timeline</p>
    <h2>Six months, start to finish</h2>
    <ol class="timeline">
      <li><time>March</time><span>Customer interviews and analytics review</span></li>
      <li><time>April</time><span>New designs, tested with real shoppers</span></li>
      <li><time>May to June</time><span>Build, product import and staff training</span></li>
      <li><time>July</time><span>Launch, with daily fixes for the first two weeks</span></li>
      <li><time>August</time><span>Results review and next-step plan</span></li>
    </ol>
  </section>

  <div class="cta">
    <div><h2>Want results like these?</h2><p>Tell us about your project. We reply within a day.</p></div>
    <a class="btn" href="mailto:hello@northwind.example?subject=Working%20together">Work with us</a>
  </div>
</main>
</body>
</html>
`;

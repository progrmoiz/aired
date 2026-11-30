export const PITCH_DECK_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="aired" content="deck">
<title>Relay · Seed pitch</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks below. */
  /* Each top-level <section> is one slide, designed at 1280 × 720. aired scales it to fit and adds the controls. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  section { padding: 72px 96px; display: flex; flex-direction: column; justify-content: center; gap: 28px; background: var(--bg); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); margin: 0; letter-spacing: -0.03em; }
  h1 { font-size: 112px; font-weight: 600; line-height: 1; }
  h2 { font-size: 60px; font-weight: 600; line-height: 1.08; max-width: 1000px; }
  h3 { font-size: 30px; font-weight: 600; letter-spacing: -0.01em; }
  p, li { font-size: 30px; line-height: 1.4; color: var(--muted); margin: 0; }
  ul { margin: 0; padding-left: 1.1em; display: grid; gap: 14px; }
  li::marker { color: var(--accent); }
  a { color: inherit; } a:focus-visible { outline: 3px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
  .kicker { font-size: 20px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; color: var(--accent); }
  .dark { background: var(--accent); color: var(--on-accent); }
  .dark p, .dark .kicker { color: var(--on-accent); opacity: 0.85; }
  .big { font-size: 40px; color: var(--text); }
  .row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 56px; align-items: center; }
  .card { border: 1px solid var(--line); border-radius: calc(var(--r) * 2); padding: 32px; background: var(--soft); display: grid; gap: 10px; align-content: start; }
  .card p { font-size: 24px; }
  .stat b { display: block; font-size: 72px; font-weight: 600; letter-spacing: -0.03em; color: var(--accent); line-height: 1.05; }
  .stat span { font-size: 24px; color: var(--muted); }
  svg { display: block; width: 100%; height: auto; }
  .s-frame { fill: var(--bg); stroke: var(--line); stroke-width: 2; }
  .s-bar { fill: var(--soft); }
  .s-ink { fill: var(--line); }
  .s-acc { fill: var(--accent); }
  .s-on { fill: var(--on-accent); font: 600 18px sans-serif; }
  .s-txt { fill: var(--text); font: 600 20px sans-serif; }
  .s-mut { fill: var(--muted); font: 18px sans-serif; }
  .s-line { fill: none; stroke: var(--accent); stroke-width: 5; stroke-linecap: round; stroke-linejoin: round; }
  .s-grid { stroke: var(--line); stroke-width: 2; }
  .ring1 { fill: var(--soft); stroke: var(--line); stroke-width: 2; }
  .ring2 { fill: var(--line); }
  .ring3 { fill: var(--accent); }
  .legend { display: grid; gap: 22px; }
  .h-sm { font-size: 44px; }
  .legend b { display: block; font-size: 46px; color: var(--text); letter-spacing: -0.02em; line-height: 1.1; }
  .legend p { font-size: 24px; }
  table { width: 100%; border-collapse: collapse; font-size: 26px; }
  th, td { padding: 18px 20px; border-bottom: 2px solid var(--line); text-align: left; }
  thead th { font-size: 22px; color: var(--muted); font-weight: 600; }
  thead th.us { color: var(--accent); }
  td.us { font-weight: 600; color: var(--text); background: var(--soft); }
  td { color: var(--muted); }
  tbody th { font-weight: 500; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .face { width: 120px; height: 120px; border-radius: 50%; background: var(--accent); color: var(--on-accent); display: grid; place-items: center; font-size: 44px; font-weight: 600; }
  .split { display: flex; height: 64px; border-radius: var(--r); overflow: hidden; }
  .split span { display: flex; align-items: center; padding: 0 20px; font-size: 22px; font-weight: 600; }
  .split .a { flex: 50; background: var(--accent); color: var(--on-accent); }
  .split .b { flex: 35; background: var(--line); color: var(--text); }
  .split .c { flex: 15; background: var(--soft); color: var(--text); }
</style>
</head>
<body>

<section class="dark">
  <p class="kicker">Seed round · 2026</p>
  <h1>Relay</h1>
  <p class="big" style="color: inherit">Client feedback, on the page, in one place.</p>
  <aside class="notes">Thank them for the time. One line on who we are: three people who ran client work at agencies and got tired of feedback scattered across email. Twenty minutes, then questions.</aside>
</section>

<section>
  <p class="kicker">The problem</p>
  <h2>Getting sign-off from a client takes weeks, not days</h2>
  <ul>
    <li>Feedback is spread across email, chat, calls and PDFs</li>
    <li>Nobody knows which version a comment was about</li>
    <li>Agencies lose about a day a week chasing answers</li>
  </ul>
  <aside class="notes">Tell the story of the launch that slipped two weeks because the client replied to an old email thread. Pause on the last bullet: that day a week is the money.</aside>
</section>

<section>
  <p class="kicker">The solution</p>
  <h2>Send one link. Clients click anywhere and leave a note.</h2>
  <div class="row">
    <div class="card"><h3>No sign-up</h3><p>Clients comment without making an account.</p></div>
    <div class="card"><h3>Every version kept</h3><p>Each note stays with the version it was about.</p></div>
    <div class="card"><h3>One inbox</h3><p>All feedback from every client, in order.</p></div>
  </div>
</section>

<section>
  <div class="two">
    <div style="display: grid; gap: 28px">
      <p class="kicker">The product</p>
      <h2>Comments live where the work is</h2>
      <p>Pins on the page, a thread for each, and a clear “approved” at the end.</p>
    </div>
    <svg viewBox="0 0 560 400" role="img" aria-labelledby="prod-t">
      <title id="prod-t">A sketch of Relay: a web page in a browser window with three numbered comment pins and an open comment saying the logo should be larger.</title>
      <rect class="s-frame" x="1" y="1" width="558" height="398" rx="16"/>
      <rect class="s-bar" x="2" y="2" width="556" height="44" rx="14"/>
      <circle class="s-ink" cx="30" cy="24" r="7"/><circle class="s-ink" cx="54" cy="24" r="7"/><circle class="s-ink" cx="78" cy="24" r="7"/>
      <rect class="s-ink" x="40" y="80" width="260" height="28" rx="6"/>
      <rect class="s-ink" x="40" y="124" width="420" height="14" rx="5"/>
      <rect class="s-ink" x="40" y="148" width="360" height="14" rx="5"/>
      <rect class="s-bar" x="40" y="186" width="230" height="160" rx="10"/>
      <rect class="s-bar" x="290" y="186" width="230" height="160" rx="10"/>
      <circle class="s-acc" cx="300" cy="94" r="18"/><text class="s-on" x="300" y="100" text-anchor="middle">1</text>
      <circle class="s-acc" cx="150" cy="260" r="18"/><text class="s-on" x="150" y="266" text-anchor="middle">2</text>
      <circle class="s-acc" cx="470" cy="300" r="18"/><text class="s-on" x="470" y="306" text-anchor="middle">3</text>
      <rect class="s-frame" x="320" y="60" width="210" height="96" rx="12"/>
      <text class="s-txt" x="338" y="94">Jordan · Acme</text>
      <text class="s-mut" x="338" y="124">Can the logo be</text>
      <text class="s-mut" x="338" y="146">a bit larger?</text>
    </svg>
  </div>
</section>

<section>
  <div class="two">
    <svg viewBox="0 0 480 480" role="img" aria-labelledby="mkt-t">
      <title id="mkt-t">Three nested circles: total market 8.2 billion dollars, reachable market 1.1 billion, our five-year target 40 million.</title>
      <circle class="ring1" cx="240" cy="240" r="230"/>
      <circle class="ring2" cx="240" cy="300" r="150"/>
      <circle class="ring3" cx="240" cy="360" r="80"/>
    </svg>
    <div class="legend">
      <p class="kicker">Market size</p>
      <h2 class="h-sm">A big market with a clear first slice</h2>
      <div><b>$8.2B</b><p>Every agency and freelancer who sends work for review</p></div>
      <div><b>$1.1B</b><p>Small agencies in English-speaking markets</p></div>
      <div><b style="color: var(--accent)">$40M</b><p>Our five-year target: 1% of that</p></div>
    </div>
  </div>
</section>

<section>
  <p class="kicker">Business model</p>
  <h2>Free to start, paid per team</h2>
  <div class="row">
    <div class="card"><h3>Free</h3><p class="stat"><b>$0</b></p><p>Three projects. How most teams find us.</p></div>
    <div class="card" style="border-color: var(--accent)"><h3>Pro</h3><p class="stat"><b>$12</b><span>per person a month</span></p><p>Unlimited projects. 80% of revenue.</p></div>
    <div class="card"><h3>Agency</h3><p class="stat"><b>$49</b><span>per person a month</span></p><p>Client portals, your branding, SSO.</p></div>
  </div>
</section>

<section>
  <p class="kicker">Traction</p>
  <h2>Growing every month, with no paid ads</h2>
  <div class="two" style="grid-template-columns: 1.3fr 1fr">
    <svg viewBox="0 0 640 360" role="img" aria-labelledby="tr-t">
      <title id="tr-t">Monthly recurring revenue over 2026, rising from 2 thousand dollars in January to 38 thousand in December.</title>
      <line class="s-grid" x1="40" y1="300" x2="620" y2="300"/><line class="s-grid" x1="40" y1="180" x2="620" y2="180"/><line class="s-grid" x1="40" y1="60" x2="620" y2="60"/>
      <polyline class="s-line" points="40,292 93,288 145,282 198,274 251,262 303,250 356,232 409,210 461,182 514,150 567,110 620,74"/>
      <circle class="s-acc" cx="620" cy="74" r="10"/>
      <text class="s-mut" x="40" y="336">Jan 2026</text><text class="s-mut" x="620" y="336" text-anchor="end">Dec 2026</text>
      <text class="s-txt" x="600" y="50" text-anchor="end">$38k MRR</text>
    </svg>
    <div class="legend">
      <div class="stat"><b>1,400</b><span>paying teams</span></div>
      <div class="stat"><b>31%</b><span>monthly growth since June</span></div>
      <div class="stat"><b>2.1%</b><span>monthly churn</span></div>
    </div>
  </div>
  <aside class="notes">MRR means monthly recurring revenue. No paid ads yet: almost all of this came from clients seeing Relay and signing up their own agency. That loop is the story.</aside>
</section>

<section>
  <p class="kicker">Competition</p>
  <h2>Built for client sign-off, not for designers</h2>
  <table>
    <thead><tr><th scope="col"><span class="sr">Feature</span></th><th scope="col" class="us">Relay</th><th scope="col">Email</th><th scope="col">Project tools</th><th scope="col">Design tools</th></tr></thead>
    <tbody>
      <tr><th scope="row">Comments on the live page</th><td class="us">Yes</td><td>No</td><td>No</td><td>Partly</td></tr>
      <tr><th scope="row">Clients need no account</th><td class="us">Yes</td><td>Yes</td><td>No</td><td>No</td></tr>
      <tr><th scope="row">Notes tied to a version</th><td class="us">Yes</td><td>No</td><td>Partly</td><td>Yes</td></tr>
      <tr><th scope="row">Under $15 a person</th><td class="us">Yes</td><td>Yes</td><td>Partly</td><td>No</td></tr>
    </tbody>
  </table>
</section>

<section>
  <p class="kicker">Team</p>
  <h2>We lived this problem for ten years</h2>
  <div class="row">
    <div class="card"><div class="face" aria-hidden="true">SR</div><h3>Sam Rivera, CEO</h3><p>Ran client services at a 40-person agency.</p></div>
    <div class="card"><div class="face" aria-hidden="true">PS</div><h3>Priya Shah, CTO</h3><p>Built review tools used by thousands of designers.</p></div>
    <div class="card"><div class="face" aria-hidden="true">AK</div><h3>Alex Kim, Design</h3><p>Led product design at two software startups.</p></div>
  </div>
</section>

<section>
  <p class="kicker">The ask</p>
  <h2>Raising $1.5M to reach $100k MRR</h2>
  <div class="split" role="img" aria-label="Use of funds: product 50%, sales and marketing 35%, operations 15%">
    <span class="a">Product 50%</span><span class="b">Sales and marketing 35%</span><span class="c">Ops 15%</span>
  </div>
  <ul>
    <li>Hire four engineers and one support lead</li>
    <li>Launch the agency plan and integrations</li>
    <li>18 months of runway</li>
  </ul>
  <aside class="notes">Be specific: who we already have interest from, the lead we want, and when we plan to close. Then stop talking and take questions.</aside>
</section>

<section class="dark">
  <p class="kicker">Thank you</p>
  <h2>Let's talk</h2>
  <p class="big" style="color: inherit">sam@relay.example · relay.example</p>
</section>

</body>
</html>
`;

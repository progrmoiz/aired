export const MONTHLY_REPORT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>November 2026 report · Acme Co</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --chart: var(--brand-chart-1, var(--accent)); --r: var(--brand-radius, 8px); --good: color-mix(in srgb, #15803d 60%, var(--text)); --bad: color-mix(in srgb, #b91c1c 60%, var(--text)); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); font-weight: 600; letter-spacing: -0.02em; line-height: 1.2; }
  main { max-width: 880px; margin: 0 auto; padding: 56px 20px 96px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .eyebrow { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0; }
  h1 { font-size: clamp(30px, 5.5vw, 44px); margin: 10px 0 8px; }
  .by { color: var(--muted); margin: 0 0 32px; }
  h2 { font-size: 22px; margin: 48px 0 14px; }
  h3 { font-size: 16px; margin: 20px 0 6px; }
  p { margin: 0 0 12px; }
  .summary { font-size: 18px; padding: 20px 24px; background: var(--soft); border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; list-style: none; padding: 0; margin: 0; }
  .kpi { border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 16px 18px; }
  .kpi h3 { margin: 0; font-size: 14px; font-weight: 500; color: var(--muted); letter-spacing: 0; }
  .kpi b { display: block; font-size: 30px; font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; margin: 4px 0; }
  .chg { margin: 0; font-size: 14px; font-weight: 500; }
  .good { color: var(--good); }
  .bad { color: var(--bad); }
  figure { margin: 0; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 16px; }
  figcaption { font-size: 14px; color: var(--muted); margin-bottom: 8px; }
  svg { display: block; width: 100%; height: auto; }
  .grid line { stroke: var(--line); }
  .axis { fill: var(--muted); font-size: 13px; }
  .bar { fill: var(--chart); opacity: 0.6; }
  .bar.now { opacity: 1; }
  .val { fill: var(--text); font-size: 13px; font-weight: 600; }
  details { margin-top: 10px; font-size: 14px; }
  summary { cursor: pointer; color: var(--muted); }
  table { border-collapse: collapse; margin-top: 8px; width: 100%; max-width: 360px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  td { text-align: right; }
  ul { padding-left: 1.2em; margin: 0 0 12px; }
  li { margin: 4px 0; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0 32px; }
  .todo { list-style: none; padding: 0; }
  .todo li { display: flex; gap: 10px; align-items: baseline; padding: 10px 0; border-bottom: 1px solid var(--line); margin: 0; }
  .tag { flex: none; font-size: 12px; font-weight: 600; border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; color: var(--muted); }
  .tag.done { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .notes { color: var(--muted); }
  a { color: inherit; }
  @media (max-width: 560px) { .axis, .val { font-size: 24px; } }
  @media print { body { background: #fff; color: #000; } .kpi, figure { break-inside: avoid; } details { display: none; } }
</style>
</head>
<body>
<main>
  <p class="eyebrow">Monthly report</p>
  <h1>November 2026 for Acme Co</h1>
  <p class="by">Prepared by Northwind Studio · 1 December 2026</p>

  <h2>Summary</h2>
  <p class="summary">Website visits grew 18% on October, mostly from search. Sign-ups followed, up 11%. Ad spend stayed flat, so each new sign-up cost less. Next month we focus on the pricing page, where most visitors leave.</p>

  <h2>Key numbers</h2>
  <ul class="kpis">
    <li class="kpi"><h3>Visits</h3><b>28,530</b><p class="chg good"><span aria-hidden="true">↑</span> Up 18% on October</p></li>
    <li class="kpi"><h3>Sign-ups</h3><b>680</b><p class="chg good"><span aria-hidden="true">↑</span> Up 11% on October</p></li>
    <li class="kpi"><h3>Cost per sign-up</h3><b>$12.75</b><p class="chg good"><span aria-hidden="true">↓</span> Down 10%, cheaper</p></li>
    <li class="kpi"><h3>Pricing page exits</h3><b>64%</b><p class="chg bad"><span aria-hidden="true">↑</span> Up 2 points, worse</p></li>
  </ul>

  <h2>Visits over six months</h2>
  <figure>
    <figcaption>Monthly website visits, June to November 2026</figcaption>
    <svg viewBox="0 0 600 250" role="img" aria-labelledby="chart-title">
      <title id="chart-title">Bar chart of monthly visits: June 18,900; July 20,400; August 19,800; September 22,600; October 24,180; November 28,530.</title>
      <g class="grid"><line x1="48" y1="30" x2="590" y2="30"/><line x1="48" y1="90" x2="590" y2="90"/><line x1="48" y1="150" x2="590" y2="150"/><line x1="48" y1="210" x2="590" y2="210"/></g>
      <g class="axis" text-anchor="end"><text x="40" y="34">30k</text><text x="40" y="94">20k</text><text x="40" y="154">10k</text><text x="40" y="214">0</text></g>
      <g>
        <rect class="bar" x="68" y="96.6" width="56" height="113.4" rx="4"/>
        <rect class="bar" x="156" y="87.6" width="56" height="122.4" rx="4"/>
        <rect class="bar" x="244" y="91.2" width="56" height="118.8" rx="4"/>
        <rect class="bar" x="332" y="74.4" width="56" height="135.6" rx="4"/>
        <rect class="bar" x="420" y="64.9" width="56" height="145.1" rx="4"/>
        <rect class="bar now" x="508" y="38.8" width="56" height="171.2" rx="4"/>
      </g>
      <g class="val" text-anchor="middle"><text x="96" y="88">18.9k</text><text x="184" y="79">20.4k</text><text x="272" y="83">19.8k</text><text x="360" y="66">22.6k</text><text x="448" y="57">24.2k</text><text x="536" y="30">28.5k</text></g>
      <g class="axis" text-anchor="middle"><text x="96" y="234">Jun</text><text x="184" y="234">Jul</text><text x="272" y="234">Aug</text><text x="360" y="234">Sep</text><text x="448" y="234">Oct</text><text x="536" y="234">Nov</text></g>
    </svg>
    <details>
      <summary>Show the numbers as a table</summary>
      <table>
        <thead><tr><th scope="col">Month</th><th scope="col">Visits</th></tr></thead>
        <tbody>
          <tr><th scope="row">June</th><td>18,900</td></tr>
          <tr><th scope="row">July</th><td>20,400</td></tr>
          <tr><th scope="row">August</th><td>19,800</td></tr>
          <tr><th scope="row">September</th><td>22,600</td></tr>
          <tr><th scope="row">October</th><td>24,180</td></tr>
          <tr><th scope="row">November</th><td>28,530</td></tr>
        </tbody>
      </table>
    </details>
  </figure>

  <h2>What we did</h2>
  <div class="cols">
    <div>
      <h3>Search</h3>
      <ul>
        <li>Rewrote the five pages that get the most search visits</li>
        <li>Fixed 38 broken links found in the site audit</li>
      </ul>
    </div>
    <div>
      <h3>Ads</h3>
      <ul>
        <li>Paused the two campaigns with the highest cost per sign-up</li>
        <li>Tested a shorter headline: 9% more clicks</li>
      </ul>
    </div>
  </div>

  <h2>What's next</h2>
  <ul class="todo">
    <li><span class="tag done">Done</span><span>Agree December priorities with your team</span></li>
    <li><span class="tag">To do</span><span>Test a simpler pricing page with two plans instead of four</span></li>
    <li><span class="tag">To do</span><span>Add customer quotes to the sign-up page</span></li>
    <li><span class="tag">To do</span><span>Send the next report on 4 January</span></li>
  </ul>

  <h2>Notes</h2>
  <p class="notes">The holiday weeks usually bring fewer visits, so expect December to dip. Questions? Reply to this report or email <a href="mailto:hello@northwind.example">hello@northwind.example</a>.</p>
</main>
</body>
</html>
`;

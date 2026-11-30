export const TEAM_UPDATE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Team update · Week of 30 November 2026</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); --good: color-mix(in srgb, #15803d 60%, var(--text)); --warn: color-mix(in srgb, #b45309 60%, var(--text)); --bad: color-mix(in srgb, #b91c1c 60%, var(--text)); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; line-height: 1.2; margin: 0; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  main { max-width: 900px; margin: 0 auto; padding: 48px 20px 96px; }
  .eyebrow { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 6px; }
  h1 { font-size: clamp(30px, 5.5vw, 44px); letter-spacing: -0.03em; }
  .by { color: var(--muted); margin: 8px 0 0; }
  h2 { font-size: 20px; margin: 44px 0 14px; display: flex; align-items: center; gap: 10px; }
  h2 .count { font-size: 13px; font-weight: 600; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 0 8px; }
  ul { margin: 0; padding-left: 1.2em; }
  li { margin: 6px 0; }
  .highlights { list-style: none; padding: 0; display: grid; gap: 10px; }
  .highlights li { padding: 14px 16px 14px 44px; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); position: relative; margin: 0; }
  .highlights li::before { content: "★"; position: absolute; left: 16px; top: 13px; color: var(--accent); }
  .metrics { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .metrics li { margin: 0; padding: 14px 16px; background: var(--soft); border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); }
  .metrics span { display: block; font-size: 13px; color: var(--muted); }
  .metrics b { display: block; font-size: 26px; font-weight: 650; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .metrics small { font-size: 13px; color: var(--muted); }
  .board { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
  .col { border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: 16px; }
  .col h2 { margin: 0 0 12px; font-size: 17px; }
  .items { list-style: none; padding: 0; display: grid; gap: 10px; }
  .items li { margin: 0; display: grid; gap: 2px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
  .items li:last-child { border-bottom: 0; padding-bottom: 0; }
  .items small { color: var(--muted); }
  .status { justify-self: start; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; padding: 1px 8px; border-radius: 999px; border: 1px solid currentColor; }
  .s-done { color: var(--good); }
  .s-doing { color: var(--warn); }
  .s-blocked { color: var(--bad); }
  table { width: 100%; border-collapse: collapse; font-size: 15px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  thead th { font-size: 13px; color: var(--muted); font-weight: 600; }
  .table-wrap { overflow-x: auto; }
  .lvl { font-weight: 700; font-size: 13px; }
  .shout { list-style: none; padding: 0; display: grid; gap: 10px; }
  .shout li { display: flex; gap: 12px; align-items: flex-start; margin: 0; }
  .avatar { flex: none; width: 36px; height: 36px; border-radius: 50%; background: var(--accent); color: var(--on-accent); display: grid; place-items: center; font-size: 13px; font-weight: 700; }
  .next { counter-reset: n; list-style: none; padding: 0; display: grid; gap: 8px; }
  .next li { counter-increment: n; display: flex; gap: 12px; margin: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--r); }
  .next li::before { content: counter(n); font-weight: 700; color: var(--accent); min-width: 1.2em; }
  footer { margin-top: 48px; color: var(--muted); font-size: 14px; }
</style>
</head>
<body>
<main>
  <p class="eyebrow">Weekly team update</p>
  <h1>Week of 30 November 2026</h1>
  <p class="by">Product team · written by Sam Rivera</p>

  <h2>Highlights</h2>
  <ul class="highlights">
    <li>The new onboarding flow went live on Tuesday. Early sign-up completion is up from 58% to 71%.</li>
    <li>We closed the last two bugs from the November customer survey.</li>
    <li>Priya's talk at the regional meetup brought in 40 trial sign-ups.</li>
  </ul>

  <h2>Numbers this week</h2>
  <ul class="metrics">
    <li><span>New sign-ups</span><b>412</b><small>Up 9% on last week</small></li>
    <li><span>Active teams</span><b>1,395</b><small>Up 2% on last week</small></li>
    <li><span>Support replies</span><b>3.2 h</b><small>Down from 4.1 h, faster</small></li>
    <li><span>Bugs open</span><b>18</b><small>Down 6 on last week</small></li>
  </ul>

  <div class="board" style="margin-top: 44px">
    <section class="col" aria-labelledby="h-shipped">
      <h2 id="h-shipped">Shipped <span class="count">3</span></h2>
      <ul class="items">
        <li><span class="status s-done">Done</span><span>New onboarding flow</span><small>Alex, Priya</small></li>
        <li><span class="status s-done">Done</span><span>CSV export for reports</span><small>Jordan</small></li>
        <li><span class="status s-done">Done</span><span>Faster search on large accounts</span><small>Priya</small></li>
      </ul>
    </section>
    <section class="col" aria-labelledby="h-progress">
      <h2 id="h-progress">In progress <span class="count">2</span></h2>
      <ul class="items">
        <li><span class="status s-doing">In progress</span><span>Team billing page</span><small>Alex · due 11 December</small></li>
        <li><span class="status s-doing">In progress</span><span>Mobile app beta</span><small>Morgan · due 18 December</small></li>
      </ul>
    </section>
    <section class="col" aria-labelledby="h-blocked">
      <h2 id="h-blocked">Blocked <span class="count">1</span></h2>
      <ul class="items">
        <li><span class="status s-blocked">Blocked</span><span>Calendar integration</span><small>Waiting on API access from the vendor</small></li>
      </ul>
    </section>
  </div>

  <h2>Risks</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th scope="col">Risk</th><th scope="col">Level</th><th scope="col">What we're doing</th></tr></thead>
      <tbody>
        <tr><th scope="row">Mobile beta may slip past the holidays</th><td class="lvl" style="color: var(--warn)">Medium</td><td>Cutting offline mode from the first release</td></tr>
        <tr><th scope="row">Calendar integration still blocked</th><td class="lvl" style="color: var(--bad)">High</td><td>Escalated to the vendor; fallback plan by Friday</td></tr>
      </tbody>
    </table>
  </div>

  <h2>Shout-outs</h2>
  <ul class="shout">
    <li><span class="avatar" aria-hidden="true">PS</span><span><b>Priya</b> stayed late to fix the search slowdown before a big customer demo.</span></li>
    <li><span class="avatar" aria-hidden="true">JO</span><span><b>Jordan</b> answered 60 support tickets while the team was at the meetup.</span></li>
  </ul>

  <h2>Next week's priorities</h2>
  <ol class="next">
    <li>Finish the team billing page and test it with three customers</li>
    <li>Get the calendar integration unblocked, or switch to the fallback</li>
    <li>Send the mobile beta to the first 50 testers</li>
  </ol>

  <footer>Questions or something missing? Reply in the team channel or email <a href="mailto:team@example.com">team@example.com</a>.</footer>
</main>
</body>
</html>
`;

export const LINK_IN_BIO_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Riley Morgan · Links</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  html { min-height: 100%; background: var(--bg); }
  body { margin: 0; min-height: 100vh; background: radial-gradient(120% 60% at 50% 0%, var(--soft), var(--bg) 70%); color: var(--text); font: 16px/1.5 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1 { font-family: var(--brand-font-heading, inherit); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  main { max-width: 480px; margin: 0 auto; padding: 56px 20px 48px; text-align: center; }
  .avatar { width: 104px; height: 104px; margin: 0 auto 16px; display: block; }
  .avatar circle { fill: var(--accent); }
  .avatar text { fill: var(--on-accent); font: 700 38px var(--brand-font-heading, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); letter-spacing: -0.02em; }
  h1 { font-size: 26px; letter-spacing: -0.02em; margin: 0 0 6px; line-height: 1.2; }
  .bio { color: var(--muted); margin: 0 auto 28px; max-width: 30em; }
  .links { list-style: none; padding: 0; margin: 0 0 32px; display: grid; gap: 12px; }
  .links a { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 56px; padding: 14px 20px; border-radius: calc(var(--r) * 1.5); border: 1px solid var(--line); background: var(--bg); color: var(--text); text-decoration: none; font-weight: 600; transition: transform 0.15s ease, border-color 0.15s ease; }
  .links a:hover { border-color: var(--accent); transform: translateY(-1px); }
  .links a.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .links small { display: block; font-weight: 400; font-size: 13px; opacity: 0.8; }
  .social { display: flex; justify-content: center; gap: 8px; list-style: none; padding: 0; margin: 0 0 32px; }
  .social a { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; color: var(--muted); border: 1px solid var(--line); background: var(--bg); }
  .social a:hover { color: var(--accent); border-color: var(--accent); }
  .social svg { width: 20px; height: 20px; }
  footer { font-size: 13px; color: var(--muted); }
  @media (prefers-reduced-motion: reduce) { .links a { transition: none; } .links a:hover { transform: none; } }
</style>
</head>
<body>
<main>
  <svg class="avatar" viewBox="0 0 104 104" role="img" aria-labelledby="avatar-t"><title id="avatar-t">Riley Morgan</title><circle cx="52" cy="52" r="52"/><text x="52" y="66" text-anchor="middle">RM</text></svg>
  <h1>Riley Morgan</h1>
  <p class="bio">Illustrator and designer. I draw maps, book covers and the odd cat.</p>

  <ul class="links">
    <li><a class="primary" href="https://example.com/shop"><span>Shop prints<small>New winter collection</small></span></a></li>
    <li><a href="https://example.com/portfolio">Portfolio</a></li>
    <li><a href="https://example.com/newsletter">Monthly newsletter</a></li>
    <li><a href="https://example.com/commissions">Commissions: open for January</a></li>
    <li><a href="https://example.com/podcast">Latest podcast interview</a></li>
    <li><a href="mailto:hello@example.com">Email me</a></li>
  </ul>

  <ul class="social">
    <li><a href="https://example.com/instagram" aria-label="Instagram"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="0.8" fill="currentColor"/></svg></a></li>
    <li><a href="https://example.com/youtube" aria-label="YouTube"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="m10 9 5 3-5 3z" fill="currentColor"/></svg></a></li>
    <li><a href="https://example.com/x" aria-label="X"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l16 16M20 4 4 20"/></svg></a></li>
    <li><a href="https://example.com/linkedin" aria-label="LinkedIn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 10v7M8 7v.01M12 17v-4a2 2 0 0 1 4 0v4M12 10v7"/></svg></a></li>
    <li><a href="https://example.com/dribbble" aria-label="Dribbble"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 3.8c4 5 6 10.5 7 16.4M3.2 10.5c6 .5 11-1 15-5M5.6 18.4c3-4 8-6 15-4.6"/></svg></a></li>
  </ul>

  <footer>© 2026 Riley Morgan</footer>
</main>
</body>
</html>
`;

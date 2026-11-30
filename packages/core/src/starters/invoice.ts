export const INVOICE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice INV-2026-014 · Northwind Studio</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--soft); color: var(--text); font: 15px/1.55 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .toolbar { max-width: 820px; margin: 0 auto; padding: 24px 20px 0; display: flex; justify-content: flex-end; }
  button { font: inherit; font-weight: 600; background: var(--accent); color: var(--on-accent); border: 0; border-radius: var(--r); padding: 10px 16px; cursor: pointer; }
  .sheet { max-width: 820px; margin: 16px auto 64px; background: var(--bg); border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); padding: clamp(24px, 5vw, 56px); box-shadow: 0 12px 32px -16px rgba(0, 0, 0, 0.18); }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 24px; padding-bottom: 28px; border-bottom: 2px solid var(--accent); }
  .mark { display: flex; gap: 12px; align-items: center; }
  .logo { width: 44px; height: 44px; border-radius: var(--r); background: var(--accent); color: var(--on-accent); display: grid; place-items: center; font-weight: 700; }
  .from b { display: block; font-size: 17px; }
  .muted, address { color: var(--muted); font-style: normal; }
  h1 { font-size: 34px; margin: 0; text-align: right; }
  .num { text-align: right; color: var(--muted); margin: 2px 0 0; }
  .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 20px; margin: 28px 0; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 6px; font-weight: 600; }
  dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 16px; }
  dt { color: var(--muted); }
  dd { margin: 0; font-weight: 500; }
  .items { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; min-width: 460px; }
  thead th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--line); }
  tbody td, tbody th { padding: 14px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
  tbody th { font-weight: 500; }
  tbody th small { display: block; color: var(--muted); font-weight: 400; }
  .n { text-align: right !important; white-space: nowrap; }
  tfoot th, tfoot td { padding: 8px; text-align: right; }
  tfoot th { font-weight: 400; color: var(--muted); }
  tfoot .total th, tfoot .total td { font-size: 18px; font-weight: 700; color: var(--text); border-top: 2px solid var(--text); padding-top: 12px; }
  .due { margin: 28px 0; padding: 18px 20px; border-radius: var(--r); background: var(--soft); border: 1px solid var(--line); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: baseline; }
  .due b { font-size: 24px; }
  .pay { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 24px; }
  p { margin: 0 0 8px; }
  footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 13px; }
  a { color: inherit; }
  @media (max-width: 520px) { h1, .num { text-align: left; } .sheet { padding: 20px 16px; } table { min-width: 0; font-size: 14px; } thead th, tbody td, tbody th, tfoot th, tfoot td { padding-left: 4px; padding-right: 4px; } }
  @media print {
    @page { size: auto; margin: 14mm; }
    :root, :root:not(:has(#aired-brand)) { --bg: #ffffff; --text: #000000; --muted: #444444; --line: #cccccc; --soft: #f5f5f5; color-scheme: light; }
    body { background: #ffffff; color: #000000; font-size: 11pt; }
    .toolbar, button { display: none !important; }
    .sheet { box-shadow: none; border: 0; margin: 0; padding: 0; max-width: none; border-radius: 0; }
    .items { overflow: visible; }
    table { min-width: 0; }
    tr, .due, .pay > div { break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="toolbar"><button type="button" onclick="window.print()">Print or save as PDF</button></div>
<main class="sheet">
  <header>
    <div class="mark">
      <div class="logo" aria-hidden="true">N</div>
      <div class="from"><b>Northwind Studio</b><address>12 Example Street, Springfield<br>hello@northwind.example</address></div>
    </div>
    <div>
      <h1>Invoice</h1>
      <p class="num">INV-2026-014</p>
    </div>
  </header>

  <div class="meta">
    <div>
      <h2>Bill to</h2>
      <p><b>Acme Co</b></p>
      <address>Attn: Jordan Lee<br>400 Sample Avenue, Riverside<br>accounts@acme.example</address>
    </div>
    <div>
      <h2>Details</h2>
      <dl>
        <dt>Issued</dt><dd>1 December 2026</dd>
        <dt>Due</dt><dd>15 December 2026</dd>
        <dt>PO number</dt><dd>[PO number]</dd>
      </dl>
    </div>
  </div>

  <div class="items">
    <table>
      <caption class="muted" style="text-align: left; padding-bottom: 8px">Work for November 2026, in US dollars</caption>
      <thead><tr><th scope="col">Description</th><th scope="col" class="n">Qty</th><th scope="col" class="n">Rate</th><th scope="col" class="n">Amount</th></tr></thead>
      <tbody>
        <tr><th scope="row">Design sprint<small>Research, layouts and two rounds of changes</small></th><td class="n">1</td><td class="n">$4,800.00</td><td class="n">$4,800.00</td></tr>
        <tr><th scope="row">Website build<small>Hours, as agreed</small></th><td class="n">40</td><td class="n">$95.00</td><td class="n">$3,800.00</td></tr>
        <tr><th scope="row">Hosting setup<small>One-off</small></th><td class="n">1</td><td class="n">$250.00</td><td class="n">$250.00</td></tr>
      </tbody>
      <tfoot>
        <tr><th scope="row" colspan="3">Subtotal</th><td class="n">$8,850.00</td></tr>
        <tr><th scope="row" colspan="3">Tax (10%)</th><td class="n">$885.00</td></tr>
        <tr class="total"><th scope="row" colspan="3">Total</th><td class="n">$9,735.00</td></tr>
      </tfoot>
    </table>
  </div>

  <div class="due"><span>Amount due by 15 December 2026</span><b>$9,735.00</b></div>

  <div class="pay">
    <div>
      <h2>Payment details</h2>
      <dl>
        <dt>Bank</dt><dd>[bank name]</dd>
        <dt>Account name</dt><dd>Northwind Studio</dd>
        <dt>Account number</dt><dd>[account number]</dd>
        <dt>Sort / routing</dt><dd>[sort or routing code]</dd>
        <dt>Reference</dt><dd>INV-2026-014</dd>
      </dl>
    </div>
    <div>
      <h2>Notes</h2>
      <p>Thank you for your business. Payment is due within 14 days. Please use the invoice number as the reference.</p>
      <p class="muted">Questions about this invoice? Email <a href="mailto:hello@northwind.example">hello@northwind.example</a>.</p>
    </div>
  </div>

  <footer>Northwind Studio · [company or tax registration number] · northwind.example</footer>
</main>
</body>
</html>
`;

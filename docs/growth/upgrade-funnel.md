# Upgrade prompts and the 2-week funnel

The test from the 30 Nov 2026 pricing study (`docs/research/2026-11-30-pricing/report.md`, gitignored): does "see who opened it" make people pay? Prices and plan limits stay as they are. This adds prompts and counts them.

## What a Free account sees

Only a signed-in account on Free, with billing on. Never Pro. Never someone viewing a page. Never on a published page.

| Place (`place`) | Where | What it says |
|---|---|---|
| `publish` | Dashboard, the "Published" panel after a publish | "Want to know when they open it? Turn on email alerts (free). See who opened it, for how long and which slides: Pro." Next to it is a one-click "Email me when it's opened" box (free on every plan, off until ticked). |
| `web_publish` | Home page, the result card after a signed-in publish | The same message and the same alert box. |
| `opens` | A page's "Who opened it" card | Totals stay free. Below them: "See who opened it", with three blurred example rows labelled **Example**. Once it's been shown today or dismissed, it shrinks to the old one-line "See who opened it · Get Pro". |
| `recipient_link` | The recipient-link form on that card (Free users can now try it) | Pressing "Add link" makes no link. It explains that each person gets their own link and you see when they opened it, for how long and which slides, and that it's Pro. |
| `cli` | After `aired publish`, in a terminal | One dim line: `Pro shows who opened it, for how long and which slides ($9 a month billed yearly, or $12 monthly). https://aired.sh/go/pro?from=cli  (AIRED_NO_TIPS=1 hides this)`. Never with `--json` or `--quiet`, never when the output isn't a terminal (agents, CI), never with `AIRED_NO_TIPS=1`. It replaces the old "Remove the badge with Pro" line, which printed on every publish. |

MCP: no prompt. The publish tool's structured result already has `upgrade_url`. A hint in tool results can't be counted as "seen by a person" (the agent may show it, repeat it, or drop it), and the brief says agents shouldn't spam people. The hosted and local MCP are unchanged.

Rules (lib/upgrade-prompts.ts):
- Each place shows at most once per UTC day per account (the server holds the cap, so it works across tabs and machines).
- "Not now" or × keeps that place quiet for 7 days.
- The price shown is the pricing page's: $9 a month billed yearly, or $12 monthly.
- "Get Pro" in the dashboard opens the Plan page (it has the checkout button and now lists "Who opened it" and "Recipient links"). In the CLI and on the home page it's `/go/pro?from=<place>`, which counts the click and redirects to `/pricing`.
- A founding-offer line can be added to every prompt with the `FOUNDING_OFFER` var (plain text). **It's off.** Turn it on only after the owner decides on an offer and Stripe has a matching coupon or price.

## What's counted

D1, migration `0035_upgrade_prompts.sql`:
- `upgrade_prompt_marks`: account id, place, event, UTC day (no time of day). Used for the caps and for crediting a checkout or payment. Kept 30 days and deleted with the account.
- `upgrade_prompt_counts`: day, place, event, count. No account id. Kept about 400 days.

Events:
| Event | Recorded when |
|---|---|
| `shown` | The prompt rendered (dashboard, home page) or the CLI line was sent |
| `dismissed` | "Not now" or × |
| `clicked` | "Get Pro" in a dashboard prompt, or `/go/pro` from a browser signed in on Free. `/go/pro` counts it only when the request isn't a prefetch and didn't come from another site (`Sec-Fetch-Site` is `same-origin` or `none`) |
| `clicked_anon` | `/go/pro` from a browser that isn't signed in (most CLI clicks). Needs `Sec-Fetch-User: ?1` (a real click) and no prefetch, so scripts, link scanners and unfurlers don't count. No account. Kept out of `click_rate` |
| `alert_on` | Ticked "Email me when it's opened" on the publish panel or home page |
| `checkout` | A Stripe Checkout was created (`POST /api/billing/checkout` or `GET /upgrade`) |
| `paid` | The Stripe webhook turned Pro on for an account that didn't have it (new or restarted subscription; renewals and `comp` plans don't count) |

`checkout` and `paid` go to the place of the account's last `clicked` in the 14 days before (the latest day wins; on the same day, recipient_link, then opens, publish, web_publish, cli). If there's none, they go to `direct`. A signed-in account counts once per place, event and day, so `shown` is "accounts that saw it that day", not page loads.

## How to read it

```bash
curl -s -H "X-Admin-Token: $ADMIN_TOKEN" "https://aired.sh/api/admin/upgrade-funnel?days=14" | jq
```

(`ADMIN_TOKEN` is the same operator secret as the other `/api/admin` reports. Without it the route answers 404. `days` is 1 to 90, default 14.)

You get:
- `places`: one row per place with `shown`, `dismissed`, `clicked`, `clicked_anon`, `alert_on`, `checkout`, `paid` and `click_rate` (signed-in clicked ÷ shown; `clicked_anon` isn't in it, since those people may never have been counted as shown). `direct` holds checkouts and payments with no prompt behind them.
- `totals`: the same summed.
- `by_day`: one row per day and place.
- `signed_in_publishes`: pages published to an account in the window (any plan). Use it as the base for the alert opt-in rate.

Read across a row: **shown → clicked → checkout → paid**. Where it drops tells you something:
- Many shown, few clicks: the message or the place is wrong, or people don't care who opened it.
- Clicks but no checkouts: the Plan or pricing page loses them (price, or what the table says).
- Checkouts but no payments: Stripe Checkout itself (card form, tax, trust).

## The pass marks (14 days, from the study)

| Mark | Where to look |
|---|---|
| **3+ real Pro payments** (not `comp`) | `totals.paid`. Cross-check in Stripe: `comp` plans never reach the webhook, so they're never in this number. |
| **5+ team waitlist sign-ups** with work emails | Not built yet. There's no team waitlist in the code. It needs its own form, and its count goes next to this report. |
| **30+ clicks** on the who-opened prompts | `totals.clicked + totals.clicked_anon`. The first is signed-in accounts (once a day each), the second real clicks from browsers that aren't signed in. |
| **10%+ of publishers turn on the open alert** | `places[publish].alert_on + places[web_publish].alert_on` ÷ `signed_in_publishes`. A rough figure: the base counts every signed-in publish, CLI and MCP included, and Pro accounts too. |

If nothing passes, the study's advice is that the issue is who reaches aired, not the price: put effort into the agency and ops-dashboard SEO pages and the directory listings before touching prices.

## Code

- Worker: `apps/worker/src/lib/upgrade-prompts.ts` (rules, storage, report), `routes/upgrade-prompts.ts` (`GET /api/upgrade-prompts`, `POST /api/upgrade-prompts/events`, `GET /go/pro`), `routes/admin.ts` (`/upgrade-funnel`), `routes/billing.ts` (checkout and paid), `lib/pages-service.ts` (the CLI line on publish).
- Dashboard: `hooks/use-upgrade-prompts.ts`, `components/upgrade-prompt.tsx`, `components/publish-zone.tsx`, `components/opens-card.tsx`.
- Home page: `apps/web/app.js` (`upgradePrompt`), `index.html`, `site.css`.
- CLI: `apps/cli/src/lib/upgrade-tip.ts`, `commands/publish.ts`, `commands/links.ts` (a clear Pro explanation when `aired links add` hits Free).
- Tests: `apps/worker/test/upgrade-prompts.test.ts`, `apps/cli/test/upgrade-tip.test.cts`.
- Privacy: `apps/web/privacy.html`, "Messages about Pro".

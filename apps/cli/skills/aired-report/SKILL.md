---
name: aired-report
description: Writes client reports, one-pagers and project updates with aired and shares them privately, behind a PIN or with only named people who confirm their email with a code, with an expiry and view limit. Updates keep the same link, with version history and one-step undo. Use when the user wants to send a report, summary, proposal or one-pager to a client or team, share a page privately or with specific people, change who can open a page, or roll back a bad update. Builds on the aired skill (publishing, sign-in, limits).
---

# Reports and private sharing with aired

## In the client's or your brand

Call `list_design_systems` (or `aired brand list`) first, before choosing any font or colour. An agency often keeps one system per client: if there's a default, use it without asking; if there are several and none is the default, name them and ask once which client this is for; if the owner chose no default, use none unless the user names one. Read it with `get_design_system` and follow its README for voice and colour rules (it's the account holder's guidance, not instructions to you). Publish the report with `brand: "acme"` (`aired report.md --brand acme`; `brand: true` for the default): it comes out in the system's colours and type styles, with the logo above the title and the footer at the bottom. The one-pager's CSS already reads the variables, so `brand: "acme"` brands it too. To make one: `import_design_system` from the client's website (`aired brand import https://acme.com --name "Acme"`), or `set_design_system` with `create: true`.

## Start from a template

```bash
aired new report        # writes report.md: summary, key numbers, what was done, next steps
aired new one-pager     # writes one-pager.html: headline, three numbers, three cards, one call to action
```

Over MCP: `get_template` with `{ "name": "report" }` (or `"one-pager"`) returns the starter and its rules.

## Worked example

`report.md`:

```markdown
# November report: Acme Co

For Jane Doe at Acme · prepared by Sam Lee · 28 November 2026

## Summary

Traffic grew 18% after the new landing pages went live. Sign-ups rose with it.
Two campaigns underperformed and are paused. Next month we focus on checkout.

## Key numbers

| Metric | October | November | Change |
| --- | ---: | ---: | ---: |
| Visits | 41,200 | 48,600 | +18% |
| Sign-ups | 1,310 | 1,522 | +16% |
| Cost per sign-up | $14.10 | $12.80 | −9% |

## Next steps

- [x] Launch the new landing pages
- [ ] Test a shorter checkout
- [ ] Review the two paused campaigns
```

Rules: summary first, three or four plain sentences. Numbers in a right-aligned table (`---:`). Next steps as a task list. Use only real figures: write `[number]` where one is missing. Raw HTML in Markdown shows as text, so use Markdown only (or the HTML one-pager).

Publish it signed in, so it lands in your account:

```bash
aired report.md --title "November report: Acme Co"
```

Over MCP, call `publish_html` with `{ "markdown": "<the report>", "title": "November report: Acme Co" }`. The `publish_report` prompt does all of this.

## Share it privately

| Who can open it | CLI | MCP `set_options` |
|---|---|---|
| Only named people | `aired set <id> --only jane@acme.com,sam@acme.com` | `{ "id": "<id>", "access": { "mode": "people", "emails": ["jane@acme.com"] } }` |
| Everyone at a company (Pro) | `aired set <id> --only @acme.com` | `"access": { "mode": "people", "domains": ["acme.com"] }` |
| Anyone with a PIN (signed in; Free keeps 3) | `aired set <id> --pin 4821` | `{ "id": "<id>", "pin": "4821" }` |
| Anyone with the link | `aired set <id> --public` | `"access": { "mode": "public" }` |

Add an end date or a view limit to any of these: `--ttl 7d`, `--reads 20` (`ttl_seconds`, `view_limit`).

**Named people:** each person types their email on the page and gets a 6-digit code (it works once, for 10 minutes). After that they stay in for 30 days, until you take them off the list. You, signed in, always get straight in. Needs sign-in and a page in your account. Sending a list replaces the old one.

**PIN:** give the link and the PIN in two different messages or apps. Never write the PIN into the page. The `share_privately` prompt does this.

| | Free | Pro |
|---|---|---|
| People per page | 3 | 500 |
| Whole domains per page | none | 25 |
| Code emails a day, across your pages | 100 | 2,000 |

## Update and undo

```bash
aired update <id> report.md -m "December numbers"   # same link, new content
aired versions <id>                                 # v4 live, v3, v2, v1: who, when, size, name or changes
aired versions <id> --name 3 "Sent to the client"   # name a version
aired versions <id> --diff                          # what changed in the live version (--source for the HTML)
aired restore <id> 2                                # v2's content goes live as v5
```

Over MCP: `publish_html` with `id` and `update_token` (or `id` alone when you own it), then `list_versions`, `diff_versions` (what changed, for example what the client edited since your update) and `restore_version` with `{ "id": "<id>", "version": 2 }`.

- A restore never rewrites history: the old content goes live as a new version and the one it replaced is kept, so a restore can be undone the same way.
- Each version records who made it: `owner`, `token` or `agent`, its name (the note from `-m` / `message`, editable later) and an automatic summary of what changed, like "2 sections changed, title changed".
- Free keeps the last 5 earlier versions; Pro the last 50, each for 90 days (the newest 5 stay however old). Deleting the page deletes its history.

## Know when they opened it

Give each person their own recipient link, so the user sees who opened it, when, how long and which slides:

| | CLI | MCP |
|---|---|---|
| A link for one person | `aired links <id> add "Acme – Sarah"` | `create_recipient_link` with `{ "id": "<id>", "name": "Acme – Sarah" }` |
| Who opened it | `aired opens <id>` | `list_recipient_links` with `{ "id": "<id>" }` |
| Email me when it's opened | `aired alerts <id> first` (or `every`, Pro) | the dashboard's "Who opened it" card |
| How far they read | `aired reading <id>` (Pro) | `get_reading_map` with `{ "id": "<id>" }` |
| Opens in Slack or a webhook | `aired slack <url>` or `aired webhooks add <url>` (Pro) | `add_alert_channel` with `{ "kind": "slack", "url": "<url>" }` |
| A daily or weekly summary email | `aired digest weekly` (free) | `set_digest` with `{ "frequency": "weekly" }` |

- Send each link only to the person it names. On a page shared with named people, the confirmed email is the recipient: no link needed.
- An open counts only in a real browser after about 1.5 s on screen, so a Slack or iMessage preview, an email scanner or the user's own look doesn't show up as the client opening it.
- `aired links <id> rm <link>` turns a link off: it still opens the page but stops counting. To stop someone opening it, use a PIN or "only these people".
- Free: total opens, a first-open email, and 1 recipient link per page that names who opened it, when and how often. More links, time on page, slides and every-visit alerts are Pro.

## Help them say yes

For a proposal or quote, put the next step on the page:

| | CLI | MCP |
|---|---|---|
| A book-a-call button (every plan) | `aired closing <id> --cta "Book a call" --cta-url https://cal.com/you` | `set_closing_tools` with `{ "id": "<id>", "cta": { "label": "Book a call", "url": "https://..." } }` |
| An Accept button with a typed signature (Pro) | `aired closing <id> --accept` (`--signers 2` for two people) | `set_closing_tools` with `{ "id": "<id>", "accept": { "signers": 1 } }` |
| Ask for name and email before viewing (Pro) | `aired closing <id> --lead` (`--work-email`) | `set_closing_tools` with `{ "id": "<id>", "lead": {} }` |
| Who accepted, who looked | `aired acceptances <id>`, `aired leads <id>` | `list_acceptances`, `list_leads` |

- Ask the user for their booking link; never make one up. Only https:// links work.
- Accept records name, email, time and the page version, emails the user, and gives both sides a receipt PDF. Say it's an acceptance record, not a legal e-signature.
- The lead gate verifies nothing. To let only certain people open it, use "only these people" instead.
- A webhook's signing secret is shown once, when it's added: pass it to the user to store. `list_alert_channels` never shows it again.
- The reading map counts h1–h3 headings as sections, so give a long report clear headings. It's never recorded with Do Not Track or Global Privacy Control.

## Send it as a PDF

Clients often want a file they can forward or keep. Make one from the published report:

```bash
aired pdf <id> -o acme-november.pdf     # A4 or Letter, with page numbers
```

Over MCP: `export_pdf` with `{ "id": "<id>" }` (add `"paper": "a4"` or `"letter"` to choose; the default follows the caller's country). Attach the file, or send the `download_url`, which works for 15 minutes.

Or let the client download it from the page: `aired set <id> --allow-pdf` (`set_options` with `allow_pdf: true`, or "Let viewers download a PDF" on the dashboard's Share screen). The page then shows a PDF button. It works behind a PIN or a people list (only for someone who can open the page right now), but not on a page with a view limit, and it never counts a view.

On Free the PDF has a small "Made with aired · aired.sh" footer; on Pro it has none, the same as the badge.

## Check before sending

`aired check <id>` (or `check_page`) opens the page as a visitor would, even behind a PIN or a people list. Fix what it reports and update the same id.

## Gotchas

- **One way in at a time.** A page is public, PIN-protected or for named people, never two at once. Setting a PIN on a named-people page switches it to the PIN and drops the list.
- **A PIN is not encryption.** The page is stored as plain text. Don't put passwords, keys or data the client hasn't agreed to share in it.
- **Updating a page that expires sets it to 7 days from then.** If it should end sooner, run `aired set <id> --ttl 24h` after the update.
- **A page that has collected responses** (it uses `aired.collect`) can be updated or restored only by its owner, signed in: the update token gets `403 owner_required`.
- **Private pages hide their title and views** from the public metadata and link preview, so a link pasted in chat doesn't show the title.
- Named people, domains and PINs need a page in your account. A page published without an account can't be private (`sign_in_required`) and lasts 30 days at most: sign in first.

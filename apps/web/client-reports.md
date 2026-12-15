# Send a client report and see who opened it

**Publish the report on aired and give each person their own link. The dashboard shows who opened it and when. On Pro, also for how long and which slides they read.** Any plan can email you when it's first opened.

Source: https://aired.sh/client-reports

**Video (1:03):** [Share a Claude dashboard with anyone, no login](https://www.youtube.com/watch?v=NCm-QwsElHo). Try it in Claude: "Share it with Sarah as a link. Use aired, so she can open it on her phone."

## How to do it

1. **Publish the report** A file, a deck, or a page from Claude or ChatGPT.
2. **Make a link per person** Every link opens the same page. Free: 1 per page.
3. **See who opened it** On the dashboard, and by email after the visit.

## How to send a report you can track

1. **Sign in and publish the report.** Drop the HTML file in the box above, or publish it from the command line or your AI tool. Opens are recorded for pages in an account, not for pages published without one.
2. **Open the page in your dashboard.** Find the **Who opened it** card.
3. **Make a link for each person.** Free makes 1 per page; Pro, one for everyone. Type a name like “Acme – Sarah” and press **Add link**. Copy the link and send it to Sarah.
4. **Turn on the email.** Under **Email me when it's opened**, pick First open, or Every visit (Pro).
5. **Wait for the open.** When Sarah opens her link, the card shows her name and the time, and on Pro how long the page was on screen and, for a deck, the slides she saw.

### From the command line

```
npx aired login
npx aired acme-october.html --permanent
npx aired links k7Fq2mR9xa add "Acme – Sarah"
✓ Acme – Sarah: https://aired.sh/p/k7Fq2mR9xa?r=Qp9qYwRe4dq8
Send this link to them. See who opened it: aired opens k7Fq2mR9xa
npx aired alerts k7Fq2mR9xa every
```

`npx aired opens <id>` prints the same report as the card. `npx aired links <id>` lists the links with their opens. Free makes 1 recipient link per page; more links and every-visit alerts need Pro.

### From Claude, ChatGPT or Cursor

Connect aired to your AI app once (see [connect your AI app](https://aired.sh/connect)), then ask: “Publish this report to aired and make a recipient link for Sarah at Acme.” aired's connector has a tool for recipient links (1 per page on Free), and another that lists who opened the page.

## The email you get

The email waits until the visit is over, up to about 30 minutes, so it can say how long it lasted. It goes only to your account's email. It links to your dashboard and the page, and has no tracking pixels. This is a Pro alert:

*Subject:* Acme – Sarah opened “Acme – October SEO report”

aired

“Acme – October SEO report” was opened.

- Acme – Sarah opened it 30 Nov 2026, 10:54 UTC for 1 min 5 s (desktop). Slides seen: 1–4

See every visit

You get this because you turned on open alerts for this page. Change or turn them off on the same dashboard page.

The alert from a test run of aired on 30 November 2026. In real use it also names the country.

On Free, the first-open email says who opened it (if they came through your recipient link) and when, without time on page. Turn on the hourly digest for at most one email an hour per page. Without it, a page sends at most one every 5 minutes.

## What counts as an open

An open is a real browser that had the page on screen for about a second and a half. These never count:

- Link previews in Slack, iMessage, WhatsApp, Teams and Discord
- Email security scanners, crawlers and AI fetchers
- You, when you're signed in

Opens within 30 minutes of each other are one visit. Time only counts while the tab is on screen. aired keeps no IP address, cookie or full browser string, only the device type. If the viewer's browser sends Do Not Track or Global Privacy Control, the open still counts under their link, but time, slides, country and device aren't kept. The [privacy policy](https://aired.sh/privacy) has the details.

## Keep the report private

- **PIN.** Free on 3 pages, every page on Pro. Send the PIN in a separate message.
- **Only these people.** Viewers type their email and get a 6-digit code. Free lists 3 people a page. Pro lists 500 people and 25 whole domains, like `@acme.com`. You see the email each person confirmed, so you don't need recipient links.
- **Expiry.** 1 hour, 1 day, 7 days, 30 days or never.
- **View limit.** The page stops opening after a set number of views: `npx aired set <id> --reads 20`.

A recipient link is not a password. If you turn one off, it stops counting, but it still opens the page. To control who can open a page, use a PIN, only these people or an expiry.

## What's free and what needs Pro

|  | Free | Pro |
| --- | --- | --- |
| Publish, expiry and view limits | Yes | Yes |
| Links that never expire | 25 | No limit |
| PIN | 3 pages | No limit |
| How many opens and visits | Yes | Yes |
| Email on the first open | Yes, with who and when | Yes, with who and for how long |
| Recipient links (a link per person) | 1 per page | 200 per page |
| Who opened it, when and how often | Yes, on that link | Yes, and each visit |
| Time on page, country and device | No | Yes |
| Slides seen, and time on each (decks) | No | Yes |
| Email on every visit, or for one person | No | Yes |
| Only these people (email code) | 3 people a page | 500 people and 25 domains a page |
| PDF, PowerPoint and PNG downloads | Yes | Yes, with a bigger daily allowance |
| aired badge on your pages | Shown | Off |

Pro is $9 a month billed yearly, or $12 month to month. Plans as set in aired on 1 December 2026; see [pricing](https://aired.sh/pricing). Opens are recorded the same way on both plans and kept for 90 days. If you upgrade, you also see the detail (time, slides) of earlier opens.

Get Pro for a link per person

Or publish now, no account

## Make the report with any AI tool

aired publishes any HTML page, so the report can come from anywhere. Ask Claude, ChatGPT or Gemini for “one self-contained HTML file” with your numbers and charts, then publish it. These guides show each tool: [Claude](https://aired.sh/share-claude-artifacts), [ChatGPT](https://aired.sh/share-chatgpt-html), [Gemini](https://aired.sh/share-gemini-canvas). For a report your client clicks through, make it a [deck](https://aired.sh/share-slides), and you'll see which slides they read.

Found a wrong number after you sent it? Update the page and the same links show the new version. Opens before and after the update stay on the same card.

## Let a client keep it on their phone

A public report in your account can be installed like an app from its install link, `aired.sh/p/<id>/app`. Your client gets an icon on their home screen that opens the latest version, and it still opens without signal. Pages with a PIN, a list of people or a view limit can't be installed, so nothing private is saved on a phone.

## Questions

### Can I see who opened my report on the free plan?

Yes, on one recipient link per page: who opened it, when and how often. You also see how many times it was opened and how many visits, and you can get an email on the first open. More links, each visit, time on page and slides need Pro.

### Does my client need an account to open it?

No. The link opens in any browser on any device. They never sign up.

### Do link previews in Slack or email count as opens?

No. Link previews, email security scanners, crawlers and your own views are left out. An open is a real browser with the page on screen for about a second and a half.

### What if my client forwards the link?

Opens through a forwarded link are counted under the name on that link. Make a link for each person, or share the page with only these people, so you see the email each viewer confirmed.

### Can aired track a PDF?

No. aired tracks web pages: HTML, decks and Markdown docs. You can let viewers download the page as a PDF, but opens are counted on the page.

### Will my client see that opens are tracked?

The page shows no notice. aired stores no IP address or cookie, and the [privacy policy](https://aired.sh/privacy) says what an open records. If you'd rather be upfront, say so when you send the link.

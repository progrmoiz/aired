# Send a proposal and know when they open it

**Publish the proposal or deck on aired and send each person their own link. On Pro, you get an email when they open it, with how long they read and which slides.** If you allow it, they can download it as a PDF or PowerPoint.

Source: https://aired.sh/proposals

**Video (1:06, Pro):** [See which parts of your proposal they read](https://www.youtube.com/watch?v=GJw3Vy6y0cw). Try it in Claude: "What did the Harrisons read on the aired proposal?"

**Video (1:03, Pro):** [Get a client to accept a proposal online](https://www.youtube.com/watch?v=PDeSV4abxTw). Try it in Claude: "Add an Accept button to the quote on the same aired link."

## How to do it

1. **Publish the proposal** A page or a deck, from a file or your AI tool.
2. **Send their own link** Named so you know who it is. Free: 1 per page; Pro: one per person.
3. **Know when they open it** An email after the visit, with how long they read.

## How to send it

1. **Sign in and publish the proposal.** Drop the HTML file above, run `npx aired proposal.html`, or ask your AI tool to publish it.
2. **Make a recipient link for each person.** Free makes 1 per page; Pro, one for everyone. On the page's **Who opened it** card, add “Acme – Sarah”, or run `npx aired links <id> add "Acme – Sarah"`.
3. **Turn on the email.** Pick First open to hear when they first look, or Every visit (Pro) to hear each time they come back.
4. **Send the link.** When they open it, you get an email after the visit. It says who opened it, and on Pro how long they read and, for a deck, the slides they saw.

## Send a pitch deck as slides

A deck on aired opens full screen with arrow keys, swipe on phones and a Present button. Make one from HTML (each `<section>` is a slide, with `<meta name="aired" content="deck">`) or from Markdown with `type: deck`. Claude or ChatGPT can write either. See [share your slides](https://aired.sh/share-slides) for the format.

On Pro, each visit shows the slides that person saw and the seconds on each, so you know if they reached pricing or stopped at the team slide.

## Let them download a PDF or PowerPoint

Some clients want a file for their records. Turn on **Let viewers download it** on the page's view in your dashboard (or `npx aired set <id> --allow-pdf`). The page then gets a Download menu with:

- PDF, one slide per page for a deck
- PowerPoint, for a deck
- An image (PNG) of the page or a slide
- The HTML or Markdown it was made from

Viewers never get your speaker notes. You can always export yourself: `npx aired export <id> --format pptx`, or `npx aired pdf <id>`. Add `--editable` to turn simple text slides into text boxes you can edit in PowerPoint, Keynote or Google Slides.

Downloads are off on pages with a view limit, so a file can't outlive the limit.

## Set a deadline or a view limit

- **PIN.** Free on 3 pages, every page on Pro. Send the PIN in a separate message.
- **Only these people.** Viewers type their email and get a 6-digit code. Free lists 3 people a page. Pro lists 500 people and 25 whole domains, like `@acme.com`. You see the email each person confirmed, so you don't need recipient links.
- **Expiry.** 1 hour, 1 day, 7 days, 30 days or never.
- **View limit.** The page stops opening after a set number of views: `npx aired set <id> --reads 20`.

A recipient link is not a password. If you turn one off, it stops counting, but it still opens the page. To control who can open a page, use a PIN, only these people or an expiry.

An expiry suits a quote that's only good until a date. A view limit suits a deck you only want looked at a few times.

## What your client sees

Your page, full screen, in their own browser. No account, no app, no file to save. Free pages show a small “Shared with aired” badge in the corner. Pro pages have no badge.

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

## Questions

### How do I know if a client opened my proposal?

Send them their own recipient link and turn on the open email. You get an email after their visit and see it on the dashboard. The free plan names who opened it on 1 recipient link per page; Pro gives everyone their own link, with how long they read.

### Can I see which slides an investor looked at?

Yes, on Pro. Each visit lists the slides that person saw and the seconds on each.

### Can the client download the proposal?

Yes, if you turn on viewer downloads. They get PDF, PowerPoint for decks, PNG and the source. Pages with a view limit don't offer downloads.

### Can I stop a proposal opening after a date?

Yes. Set an expiry when you publish, or change it later with `npx aired set <id> --ttl`. You can also set a view limit.

### Is this a replacement for DocSend?

For decks and proposals you send to a few people, often yes. aired doesn't host PDF files and has no data rooms. See the [DocSend comparison](https://aired.sh/docsend-alternative).

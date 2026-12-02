# aired vs Tiiny Host

**Pick aired if you share web pages and want a password and open tracking without paying for hosting.** Pick Tiiny Host if you need your own domain today, or you host PDFs, zips and other files.

Source: https://aired.sh/aired-vs-tiiny-host

## At a glance

- **No sign-up to publish** Paste and publish. Tiiny asks for an email first.
- **A password for free** Tiiny puts passwords on Solo. aired includes a PIN on Free.
- **Custom domain on both** Tiiny puts it on Solo. aired Pro connects one subdomain.

Checked on 30 November 2026 against [Tiiny Host's public pricing page](https://tiiny.host/pricing). Prices change; check theirs before you buy.

## The short answer

Tiiny Host is a general file host. It takes HTML, zip files, PDFs, images and office documents. aired does one thing: it turns a web page (an HTML file, a Markdown doc or a slide deck) into a link, and tells you when people open it.

If you share web pages, often made by Claude, ChatGPT or another AI tool, aired gives you more on the free plan. If you share files of every kind, or you need your own domain this week, Tiiny is the safer pick.

## Prices by plan

|  | Tiiny Host | aired |
| --- | --- | --- |
| Free | 1 project, 3 MB upload (0.5 MB for a PDF), 5,000 visits a month, Tiiny banner | Publish with no account, 2 MB a page, unlimited views, small aired badge |
| First paid plan | Tiny: $9 a month, or $5 billed yearly ($60 a year). No banner, analytics, QR codes | Pro: $12 a month, or $9 billed yearly ($108 a year). Who opened it, no badge, 10 MB pages |
| Next plan | Solo: $18 a month, or $13 billed yearly ($156). Custom domain, password, editing, API, link tracking | Team: coming soon |
| Higher plans | Pro: $38, or $31 billed yearly ($372). Email capture and team members. Pro Max: $89, or $74 billed yearly ($888). Large files | Business: coming soon |
| How it's charged | Per account, by number of projects | Per account |
| Refunds | No trial. 7-day money-back guarantee | 14-day refund on Pro |

Tiiny Host's pricing page opens on yearly prices; monthly billing costs more. aired from [aired's pricing page](https://aired.sh/pricing). Prices in USD, before tax.

## Features compared

|  | Tiiny Host | aired |
| --- | --- | --- |
| Sign-up to publish | Email verification | None |
| Password | Solo and up | Free PIN |
| Custom domain | Solo and up | Pro: 1 subdomain, like share.yourco.com |
| Branding on free pages | Tiiny banner | Small “Shared with aired” badge. Off on Pro |
| Visitor analytics | From Tiny | View count free. Views over time, countries and referring sites on Pro |
| Who opened it, by name | Not listed (Solo lists “link tracking”) | Pro: a link per person, time on page, slides seen, an email after each visit. Free: open counts and an email on the first open |
| How long free links last | While you log in once every 3 months | You choose: 1 hour to never |
| File types | HTML, zip, PHP, PDF, images, office documents | HTML pages, Markdown docs and slide decks. The CLI bundles a folder into one page. No PDF hosting |
| Biggest upload | 3 MB free. Large files on Pro Max | 2 MB free, 10 MB on Pro |
| Publish from AI apps | API on Solo and up. A Claude connector | Free: MCP server for Claude, ChatGPT and others, a CLI and an HTTP API |
| Team members | Pro plan | Team plan coming soon |
| Viewers pay or sign up | No | No |
| Open source | Not listed | Yes, MIT licence |

## Where Tiiny Host is better

- **Your own domain today.** Tiiny includes one from Solo. aired doesn't have custom domains yet.
- **More file types.** PDFs, zips, PHP, images and office documents. aired hosts web pages only, so a PDF has to become HTML first.
- **Bigger files.** Pro Max is built for large files. aired caps a page at 2 MB on Free and 10 MB on Pro.
- **Email capture and team seats.** Both come with Tiiny's Pro plan. aired's Team plan isn't open yet.
- **People know it.** It's one of the best-known simple hosts, so someone you send a link to may have seen the name before.

## Where aired is better

- **No sign-up.** Paste or drop a file and get a link. No email check.
- **A password on the free plan.** On Tiiny, a password needs Solo: $18 a month, or $13 billed yearly. Without one, free Tiiny content is public.
- **Links you control.** Pick 1 hour, 1 day, 7 days, 30 days or never. A free Tiiny link stays up only while you log in every 3 months.
- **See who opened it.** Free counts opens and emails you on the first one. Pro, at $9 a month billed yearly, adds a link per person, time on page and which slides they saw.
- **Built for AI-made pages.** Claude, ChatGPT, Cursor and coding agents can publish straight to aired on the free plan. Tiiny's API starts on Solo.
- **More than hosting.** Comments, design systems, live data, and slide decks with PDF, PowerPoint and PNG downloads.
- **Open source.** You can host aired yourself under the MIT licence.

## Who should pick which

- **Pick Tiiny Host** if you host files that aren't web pages, need a custom domain this week, or want a well-known name behind the link.
- **Pick aired** if you share HTML pages, decks or reports, want a password without paying, or want to know who opened what you sent.
- **Use both** if it suits you: PDFs on Tiiny, web pages on aired.

## Moving from Tiiny Host to aired

1. Download your HTML file from Tiiny Host, or open the original on your computer.
2. If it's a folder with CSS, scripts or images, run `npx aired ./folder`. It puts everything into one page.
3. Otherwise drop the file in the box below, choose how long the link lasts and add a PIN if it's private.
4. Send the new link. Keep the Tiiny project until people have switched.

More detail in the [Tiiny Host alternative guide](https://aired.sh/tiiny-host-alternative).

Compare more: [aired vs Netlify Drop](https://aired.sh/aired-vs-netlify-drop), [aired vs Pagelive](https://aired.sh/aired-vs-pagelive), [aired vs Claude artifacts](https://aired.sh/aired-vs-claude-artifacts). Or see [every comparison in one place](https://aired.sh/alternatives).

[Publish a page free](https://aired.sh/aired-vs-tiiny-host#publish) [See aired pricing](https://aired.sh/pricing)

## Questions

### Is aired cheaper than Tiiny Host?

It depends on what you need. For a password, aired is free and Tiiny starts at $13 a month billed yearly. Just to remove branding, Tiiny Tiny ($5 billed yearly) costs less than aired Pro ($9 billed yearly), but aired Pro also shows who opened your page.

### Does aired support custom domains?

Yes, on Pro: one subdomain like share.yourco.com, connected with a CNAME and a TXT record. Apex domains like yourco.com aren't supported. Tiiny Host has them from its Solo plan.

### Can aired host a PDF or a zip?

Not a PDF. aired hosts web pages, Markdown docs and decks. For a zipped site, unzip it and run `npx aired ./folder`, which bundles it into one page.

### Can Claude publish to aired, like Tiiny's connector?

Yes. Add `https://aired.sh/mcp` to Claude, ChatGPT or another app that supports MCP, or install the aired skill in Claude Code. It works on the free plan.

### Do the people I send a link to need an account?

No. On aired, viewers never pay or sign up.

# aired vs Netlify Drop

**To send one HTML page to a person, aired is simpler: the link opens right away and lasts as long as you choose.** To put a real site online and keep building it, Netlify is the better tool, and Drop is its front door.

Source: https://aired.sh/aired-vs-netlify-drop

## At a glance

- **No password wall** An unclaimed drop sits behind a password. An aired link opens straight away.
- **Lasts past an hour** Claim a drop within an hour or it stops working.
- **Netlify: a full platform** With an account you get a free custom domain and real builds.

Checked on 30 November 2026 against [Netlify's public pricing page](https://www.netlify.com/pricing/). Prices change; check theirs before you buy.

## The short answer

Netlify is a platform for developers. It hosts whole sites, runs your build on every deploy and says it serves more than 10 million developers. Drop is the quick way in: drag a folder onto a page and get a URL. That URL is meant to be claimed with an account.

aired is built for a different moment. You have one page, often made by an AI tool, and you want to send it to someone now. No claim step, no password wall, no clock.

## Prices by plan

|  | Netlify | aired |
| --- | --- | --- |
| Free | $0. A hard cap of 300 credits, 1 member, custom domain and SSL. Drop works without an account, but the link must be claimed within an hour | $0. Publish with no account, 2 MB a page, unlimited views |
| First paid plan | Personal: $9 a month, 1,000 credits | Pro: $12 a month, or $9 billed yearly ($108) |
| Next plan | Pro: $20 a month, unlimited members, 3,000 credits | Team: coming soon |
| Yearly billing | No yearly price listed | 25% off when billed yearly |
| Going over | Over the credit cap, every project on the account pauses until the next cycle | No credits. Views aren't capped |
| How it's charged | Flat plan plus usage credits | Flat, per account |

Netlify spends credits on deploys (15 each), bandwidth (20 per GB), requests and compute. aired from [aired's pricing page](https://aired.sh/pricing). Prices in USD, before tax.

## Features compared

|  | Netlify Drop and Netlify | aired |
| --- | --- | --- |
| Account to publish | None to drop. An account to keep it | None |
| Who can open a new link | A password page, until you claim the project | Anyone with the link, or only people with your PIN |
| How long the link lasts | 1 hour unless claimed. Unclaimed sites are later deleted | You choose: 1 hour to never |
| What you drop | A folder or zip. A single file has to be named index.html | One HTML file on the web. A folder with the CLI |
| Password on a kept site | Pro, $20 a month | Free PIN |
| Custom domain | Free, with an account | Not yet. Listed as Soon on Pro |
| Builds (React, Vite) | Runs your build when you're logged in | `npx aired ./app --build` builds it into one page |
| Analytics | Kept 1 day on Free, 7 days on Personal, 30 days on Pro | View count free. Charts and who opened it on Pro |
| Who opened it, by name | Not listed | Pro: a link per person, time on page, slides seen, email alerts |
| Preview card in Slack or iMessage | “Password Protection” for an unclaimed drop | The page's title and a screenshot |
| Team members | Unlimited on Pro | Team plan coming soon |
| Viewers pay or sign up | No | No |

Drop behaviour from Netlify's docs and blog, and aired's own test without an account on 29 November 2026. Netlify may change how Drop works.

## Where Netlify is better

- **Whole sites.** Many pages, real files and folders, served as they are. aired serves one page and folds the CSS, scripts and images into it.
- **Builds on every deploy.** Netlify runs your project's build, which suits a site you keep changing.
- **A free custom domain.** Even the free plan includes one, with SSL. aired doesn't offer custom domains yet.
- **Team members.** Netlify Pro has unlimited members for $20 a month. aired's Team plan isn't open yet.
- **Room to grow.** It's a full developer platform. Netlify says its yearly recurring revenue is approaching $130 million, and it keeps adding tools for people building apps with AI.

## Where aired is better

- **No claim step.** The link works for anyone the moment you publish. No password wall and no one-hour clock.
- **A password for free.** On Netlify, password-protected projects need Pro at $20 a month. aired includes a PIN on Free.
- **No credit sums.** Netlify's free plan stops at 300 credits, and going over pauses every project. aired has no credits and doesn't cap views.
- **A real link preview.** Slack and iMessage show your page's title and a picture of it.
- **Know who opened it.** Free counts opens and emails you on the first one. Pro adds names, time on page and slides seen.
- **Made for AI-made pages.** Claude, ChatGPT and coding agents publish straight to aired through MCP, the CLI or the API.

## Who should pick which

- **Pick Netlify** if you're a developer putting up a site you'll keep, you need builds and many files, or you want a free custom domain.
- **Pick aired** if you're sending one page, deck or report to a person and want it to just open.

## Moving from Netlify Drop to aired

1. Find the folder you dropped, or the HTML file inside it.
2. One file: drop it in the box below. A folder: run `npx aired ./folder`.
3. Choose how long the link lasts, add a PIN if it's private, and publish.
4. Send the new link. Claim or delete the Netlify project if you no longer need it.

The full walkthrough is in the [Netlify Drop alternative guide](https://aired.sh/netlify-drop-alternative).

Compare more: [aired vs Tiiny Host](https://aired.sh/aired-vs-tiiny-host), [aired vs ChatGPT Sites](https://aired.sh/aired-vs-chatgpt-sites), [aired vs Claude artifacts](https://aired.sh/aired-vs-claude-artifacts). Or see [every comparison in one place](https://aired.sh/alternatives).

[Publish a page free](https://aired.sh/aired-vs-netlify-drop#publish) [See aired pricing](https://aired.sh/pricing)

## Questions

### Is aired free, like Netlify Drop?

Yes. Publishing, viewing and PINs are free, and you don't need an account. Without one you can publish 20 pages an hour.

### Why does my Netlify Drop link ask for a password?

An anonymous drop is password-protected until you claim it with a Netlify account. If you don't claim it within an hour, the link stops working.

### Can I put a whole site on aired?

Not as separate files. aired serves one page, and `npx aired ./folder` bundles a folder's CSS, scripts and images into it. For a site with many pages, Netlify is the better fit.

### Does Netlify have yearly billing?

Its pricing page lists monthly prices only: Personal at $9 and Pro at $20.

### Does aired support custom domains?

Not yet. It's listed as coming soon on Pro. Netlify includes one on its free plan.

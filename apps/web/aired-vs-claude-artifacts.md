# aired vs Claude artifacts

**Keep building in Claude. Use its Share button when you're on a paid plan and the people you share with don't need a password or tracking.** Use aired when you need a link anyone outside can open, with a PIN, an expiry or a record of who opened it.

Source: https://aired.sh/aired-vs-claude-artifacts

## At a glance

- **Free plan: no public link** In Claude, new artifacts get a public link from Pro.
- **Team: inside the org** Outside sharing only if an owner allows it.
- **PIN and open counts** Claude has no password, expiry or view counts.

Checked on 30 November 2026 against [Claude's public pricing page](https://claude.com/pricing). Prices change; check theirs before you buy.

Sharing rules from Anthropic's help article [Share artifacts](https://support.claude.com/en/articles/9547008-share-artifacts), read the same day.

## The short answer

Claude makes artifacts: pages, tools, charts and documents. Its Share button gives you a link, but what that link can do depends on your plan. On Free, new artifacts can't get a public link. On Team and Enterprise, artifacts stay inside the organization unless an owner allows outside sharing. And there's no password, expiry or view count on any plan.

aired doesn't replace Claude. It's where you publish what Claude made when Claude's own sharing doesn't fit: for a client, an investor or anyone outside your company.

## Prices by plan

|  | Claude | aired |
| --- | --- | --- |
| Free | $0. No public link for new artifacts | $0. A public link for every page, no account needed |
| Individual | Pro: $20 a month, or $17 billed yearly ($200 a year). Max: $100 a month. Ultra: $200 a month. All can share by link | Pro: $12 a month, or $9 billed yearly ($108). Adds who opened it |
| Team | Standard: $25 a seat a month, or $20 billed yearly. Premium: $125, or $100 billed yearly. Artifacts stay in the org unless an owner allows outside sharing | Team: coming soon |
| Enterprise | $20 a seat a month plus usage, billed yearly, 20 seats minimum. Same sharing rules as Team | Business: coming soon |
| What you pay for | An AI assistant. Sharing is one feature of it | Publishing and tracking. Bring any AI tool |

aired from [aired's pricing page](https://aired.sh/pricing). Prices in USD, before tax.

## Features compared

|  | Claude's Share button | aired |
| --- | --- | --- |
| Public link | Pro and up. On Team and Enterprise, inside the org by default | Every plan, with no account |
| Invite by email | Up to 50 outside people per artifact. Each must sign in to Claude with that email. Invites expire after 30 days if not accepted | “Only these people”: viewers confirm their email with a code, no account. 3 people a page free, 500 people and 25 domains on Pro |
| Viewer needs a Claude account | Most public artifacts open without one. Docs and sheets need sign-in | Never |
| Artifact loads other websites | Can't be shared with “Anyone with the link” | Works. Scripts run as written |
| Parts that use Claude | Don't work for people opening a public link | Not supported. There's no Claude inside an aired page |
| Password | No | Free PIN |
| Expiry | Stays until you unpublish | You choose: 1 hour to never |
| Custom domain | No | Not yet. Listed as Soon on Pro |
| Views and who opened it | No | View count free. Names, time on page and slides on Pro |
| Comments from viewers | Not for people opening a public link | Viewers comment with a name and email (pages in an account) |
| Publish from Claude Code, the API or CI | No Share button outside the Claude apps | Yes, through MCP, the CLI or the HTTP API |

## Where Claude is better

- **It's built in.** One click in the app you're already using. No copying code.
- **Viewers can remix.** Other Claude users can make their own copy and change it in their own chat.
- **Artifacts can use Claude.** For signed-in viewers, the parts that call Claude or connected apps work. An aired page has no Claude inside.
- **Sharing inside a company.** Team and Enterprise share across the organization, with an owner in control.
- **It's already paid for.** If you have Pro or higher, link sharing costs nothing extra.

## Where aired is better

- **Outside viewers on any plan.** Including Claude Free, and including work made on a Team or Enterprise account, where your company's rules allow it.
- **Works wherever Claude runs.** Pages made in Claude Code, through the API, the Agent SDK (Anthropic's kit for building your own agents) or a CI job have no Share button. They can publish to aired.
- **A PIN, an expiry and view limits.** Claude has none of them.
- **Know who opened it.** Free counts opens and emails you on the first one. Pro shows names, time on page and slides seen.
- **No “unverified” notice.** The page shows as you made it, which matters in front of a client.
- **Your brand.** Design systems make every deck and doc Claude publishes look like your company.

## Who should pick which

- **Use Claude's Share button** when your viewers use Claude, you want them to remix it, the artifact needs Claude inside it, or you're sharing inside your company.
- **Use aired** for clients, investors and anyone outside your company, when you're on Claude Free, or when you need a PIN, an expiry or open tracking.

## Publishing a Claude artifact on aired

1. Ask Claude: **“Give me this as a single HTML file.”** Interactive artifacts are often React components that won't open on their own.
2. Copy the code and paste it in the box below, or drop the file.
3. Or let Claude publish for you: add `https://aired.sh/mcp` in Claude, or install the skill in Claude Code with `npx skills add progrmoiz/aired -g`.
4. Choose how long the link lasts, add a PIN if it's private, and send the link.

More tips, including fixing a blank page, in [share a Claude artifact](https://aired.sh/share-claude-artifacts).

Compare more: [aired vs ChatGPT Sites](https://aired.sh/aired-vs-chatgpt-sites), [aired vs Tiiny Host](https://aired.sh/aired-vs-tiiny-host), [aired vs DocSend](https://aired.sh/aired-vs-docsend). Or see [every comparison in one place](https://aired.sh/alternatives).

[Publish a page free](https://aired.sh/aired-vs-claude-artifacts#publish) [See aired pricing](https://aired.sh/pricing)

## Questions

### Can I share a Claude artifact on the free plan?

Not by public link, for new artifacts. Ask Claude for the artifact as one HTML file and publish it on aired instead.

### Why can't I share outside my company on Claude Team?

On Team and Enterprise, artifacts stay inside the organization unless an owner allows outside sharing. Check your company's rules before you publish work anywhere else.

### Do viewers need a Claude account?

For most public artifacts, no, but docs and sheets need sign-in, and email invites need a Claude account. On aired, viewers never need an account.

### Can I password-protect a Claude artifact?

Not in Claude. On aired, add a PIN before you publish and viewers type it first.

### Can Claude publish to aired for me?

Yes. In Claude Code, install the skill with `npx skills add progrmoiz/aired -g`. In apps that support MCP, add `https://aired.sh/mcp`. Then ask Claude to publish to aired.

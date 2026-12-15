# HTML to URL: turn your code into a link

**Paste your HTML below and click Publish: you get a URL that opens the page in any browser.** No account and no hosting to set up. From code, one request does the same.

Source: https://aired.sh/html-to-url

**Video (0:41):** [No AI? Drop a file on aired.sh](https://www.youtube.com/watch?v=OTfcJQnr12A). Try it: "Drop the file on aired.sh."

## How to do it

1. **Paste the code** Or drop the .html file. Up to 2 MB.
2. **Pick how long it lasts** Up to 30 days, or for good with a free account. Sign in to add a PIN.
3. **Copy the URL** Send it anywhere. It opens as a page, not code.

## Three ways to turn HTML into a URL

### 1. Paste it here

Paste the code in the box above, or drop the .html file, and click **Publish**. The URL is ready in a second or two. To look at the page before it goes online, open it in the [HTML viewer](https://aired.sh/html-viewer) first.

### 2. From a terminal

```
npx aired page.html
```

This prints the URL. It works for a folder too (`npx aired ./folder`), and puts the CSS, scripts and images inside one page. Add `--ttl 30d`, `--permanent` or `--pin 4821` to change how long it lasts or lock it (`--permanent` and `--pin` need an account: `npx aired login`). See the [CLI docs](https://aired.sh/docs#cli).

### 3. From code or a script

```
curl -X POST https://aired.sh/api/publish \
  -H "Content-Type: application/json" \
  -d '{"html": "<h1>Hello</h1>", "ttl": 604800}'
```

The answer holds the `url` and an `update_token`. `ttl` is in seconds. Send the token back with new HTML to change the page at the same URL. AI agents can do the same through aired's MCP server. See the [API docs](https://aired.sh/docs#api).

## Why not put the HTML in the URL itself?

A `data:text/html,…` URL holds the whole page inside the address. It works when you type it into your own browser, but it isn't a link you can send. Browsers block opening `data:` URLs from links, chat apps don't show a preview for them, and the address is as long as the page. A hosted URL is short and opens like any other page.

## What the URL can and can't do

- **Opens anywhere.** Phones, laptops, Slack, WhatsApp and email. Nobody needs an account.
- **Shows a preview.** Chat apps show the page's title and a screenshot of it.
- **Keeps working when you change the page.** With the update token, the page changes and the URL stays.
- **Holds one page.** Up to 2 MB, or 10 MB on Pro. Put images inside the page, or let the CLI do it.
- **Stays out of search.** Pages published without an account aren't indexed by search engines.
- **Lives on aired.sh.** Custom domains aren't available yet.

## Questions

### How do I turn HTML into a URL for free?

Paste the code in the box on this page and click Publish. It's free and needs no account.

### Can I get a URL for an HTML file on my computer?

Yes. Drop the file in the box, or run `npx aired file.html` in a terminal.

### Does the URL expire?

After 30 days without an account. Sign in (free) to keep it for good. Before you publish, you can also choose 1 hour, 1 day or 7 days.

### Can I change the page and keep the same URL?

Yes. Keep the update token you get after publishing. With it, the CLI, the API or your AI agent can replace the page, and the URL stays the same.

### Does JavaScript work at the URL?

Yes. Scripts run in a sandbox that keeps the page away from aired.sh and from your account.

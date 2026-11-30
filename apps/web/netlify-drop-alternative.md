# A Netlify Drop alternative for sharing one page

**For sending one HTML page, aired gives you a link that opens right away and lasts up to 30 days with no account, or for good with a free one.** Netlify Drop is the better pick for a whole site you plan to keep on Netlify.

Source: https://aired.sh/netlify-drop-alternative

## At a glance

- **No password wall** An unclaimed drop sits behind a shared password. An aired link opens straight away.
- **Lasts past an hour** An unclaimed drop expires after an hour. aired links last up to 30 days without an account, and for good with a free one.
- **A real preview card** Slack and iMessage show your page's title and a picture of it.

## aired vs Netlify Drop

|  | Netlify Drop, no account | aired |
| --- | --- | --- |
| Account to publish | None to drop. An account to keep it | None |
| What you drop | A project folder. A single file has to be named index.html | One HTML file here. A folder with the CLI |
| Who can open the link | A password page, until you claim the project | Anyone with the link, or only people with your PIN |
| How long the link lasts | 1 hour, unless you claim it | 1 hour to 30 days without an account; permanent with a free one |
| Preview in Slack and iMessage | "Password Protection", no picture | Your page's title and a screenshot of it |
| Update at the same link | After claiming: drop the new folder on the project's Deploys page | Yes, with the update token, the CLI, or Update link in the [viewer](https://aired.sh/html-viewer) |
| Build step (React, Vite) | Runs your build if you're logged in | `npx aired ./app --build` builds it into one page |
| How files are served | As real files and folders | As one page. The CLI puts CSS, scripts and images inside it |
| Page size | Not tested | 2 MB a page, 10 MB on Pro |

Netlify Drop tested without an account on 29 November 2026, plus Netlify's "Create deploys" docs. Netlify may change how Drop works.

## Why a drop link is hard to share

When you drop without an account, Netlify puts the project behind a password and gives you an hour to claim it. Anyone you send the link to lands on a "Password Protection" page and has to type that password. Link previews see the same page, so a Slack or iMessage card just says "Password Protection". If nobody claims the project, the link stops working after an hour.

That's fine for trying out a site you'll keep on Netlify. For sending one page to a client or a friend, it gets in the way.

## When Netlify Drop is the better choice

- You're putting up a whole site with many pages and real files, not one page.
- You'll keep the site on Netlify and are happy to claim it with an account.
- You want Netlify to run your project's build every time you deploy.

## How to share the page with aired instead

1. Drop your HTML file in the box above, or paste the code. Any file name works.
2. Choose how long the link lasts, and (signed in) add a PIN if it's private.
3. Click **Publish** and send the link. It opens with no password and no sign-in.

For a folder with an index.html plus CSS, scripts or images, run `npx aired ./folder`. It puts everything into one page. Want to see the page before you share it? Open it in the [HTML viewer](https://aired.sh/html-viewer) first.

Compare: [aired vs Netlify Drop →](https://aired.sh/aired-vs-netlify-drop)

## Questions

### Is aired free, like Netlify Drop?

Yes. Publishing and viewing are free, and you don't need an account: a page published without one lasts 30 days. A free account keeps pages for good and adds PINs. Without one you can publish 20 pages an hour.

### Does a Netlify Drop link expire?

An unclaimed drop does, after one hour (tested 29 November 2026). Claim the project with a Netlify account to keep it.

### Can I drop a whole folder on aired?

Not on the web page, which takes one HTML file. Run `npx aired ./folder` in a terminal instead. It puts the CSS, scripts and images into one page.

### Can I update the page and keep the link?

Yes. Keep the update token you get after publishing and use it with the CLI or the API, or edit the page in the [HTML viewer](https://aired.sh/html-viewer) and press Update link while the tab is open.

### Do people need a password to open an aired link?

No. The link opens for anyone, unless you add a PIN. Then they type the PIN first.

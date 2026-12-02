# Move a ChatGPT Site before hosting charges start

**OpenAI plans to charge for ChatGPT Sites hosting above your plan's allowance from 1 February 2027.** If your site is one page, export it and host it free on aired, with a link anyone can open.

Source: https://aired.sh/chatgpt-sites-alternative

## At a glance

- **Charges from 1 February 2027** Sites hosting is free until 31 January. After that, use above your allowance costs credits.
- **No plan needed** Sites needs Plus, Pro, Business or Enterprise. aired needs no account at all.
- **One page, one link** Export the code, drop it here, and send the link.

## What changes on 1 February 2027

OpenAI's Sites docs say hosting is free through 31 January 2027, and that usage shows in the app from 1 January 2027. From 1 February 2027, OpenAI plans to charge Plus, Pro and Business for hosting above the monthly allowance. Enterprise follows the organization's own agreement. Usage is counted in credits:

| What's counted | Credits |
| --- | --- |
| Each site with storage, even an empty database | 25 a month |
| Traffic | 15 per 100,000 requests |
| Database storage | 150 per GiB a month |
| File storage | 3.75 per GiB a month |
| Custom domain | 25 a month, plus the cost of the domain |
| Monthly allowance | Plus 125, Pro 375, Business 125 per seat |

From OpenAI's Sites "Usage and cost" page (learn.chatgpt.com), read 30 November 2026. "Plans to" is OpenAI's wording, and the numbers may change.

A small site may fit inside the allowance and cost nothing extra. Moving makes sense if you have several sites, want a link that doesn't depend on a ChatGPT plan, or would rather not count credits.

## ChatGPT Sites vs aired

|  | ChatGPT Sites | aired |
| --- | --- | --- |
| Who can make one | Plus, Pro, Business and Enterprise. Not Free or Go | Anyone. No account needed |
| Cost of hosting | Free until 31 January 2027, then credits above your allowance | Free. Pro adds bigger pages and visitor charts |
| Who can open it | Starts as just you. Share with invited people, your workspace, or anyone if public publishing is on | Anyone with the link, or only people with your PIN |
| Database and sign-in | Built in | No sign-in. Pages from an account can save what viewers enter (forms, polls, sign-up sheets), not a full database. See [saving data](https://aired.sh/docs#data) |
| Custom domain | Yes, 25 credits a month (not for Enterprise at launch) | Pro: 1 subdomain, like share.yourco.com |
| Visitor numbers | Unique visitors and page views (not for Enterprise sites) | A view count on every page, charts on Pro |
| What it hosts | Sites built in ChatGPT or Codex | Any HTML page: from ChatGPT, Claude, Gemini or your editor |
| Deleting | Permanent. A deleted site can't be restored | With the update token, or from the dashboard |

ChatGPT Sites details from OpenAI's help center article "Creating and managing ChatGPT sites" and the Sites docs, read 30 November 2026.

## How to move a ChatGPT Site to aired

1. In ChatGPT or Codex, ask it to export the site's source code. OpenAI's help center says Codex can save a copy for you.
2. If you get a folder, ask for **"one self-contained HTML file with the CSS, scripts and images inside it"**. Or publish the folder as it is with `npx aired ./folder`.
3. Drop the HTML file in the box above, or paste the code. To check it first, open it in the [HTML viewer](https://aired.sh/html-viewer).
4. Choose how long the link lasts (sign in free and pick Never to keep it; without an account it lasts 30 days), add a PIN if you need one (signed in), and publish.
5. Send people the new link. When it works, restrict or delete the old site in ChatGPT. Deleting there is permanent, so keep your export.

## When to stay on ChatGPT Sites

- Your site uses a real database, a sign-in, or a connection to a private system. aired publishes the page, not ChatGPT's back end.
- You want to keep changing it by chatting and republish from the same place.
- You need your own domain today, or the site is only for your company workspace.
- It fits inside your plan's allowance, so it won't cost anything extra.

On ChatGPT Free or Go, there's no Sites at all. Ask ChatGPT for one HTML file in a code block and publish it here. See [share HTML from ChatGPT](https://aired.sh/share-chatgpt-html).

Compare: [aired vs ChatGPT Sites →](https://aired.sh/aired-vs-chatgpt-sites)

## Questions

### When do ChatGPT Sites hosting charges start?

OpenAI plans to start charging Plus, Pro and Business for hosting above the monthly allowance on 1 February 2027. Hosting is free until then, and usage shows in the app from 1 January 2027.

### Will my ChatGPT Site stop working on 1 February?

OpenAI's pages don't say. They describe charges for use above the allowance, not a shutdown. Check the Usage and cost page in OpenAI's Sites docs for updates.

### Can I use aired with ChatGPT Free or Go?

Yes. Ask ChatGPT for one HTML file in a code block, paste it here and publish. No account is needed on either side.

### Does aired support custom domains?

Yes, on Pro: one subdomain like share.yourco.com, connected with a CNAME and a TXT record. Apex domains like yourco.com aren't supported. ChatGPT Sites offers one for 25 credits a month.

### Is aired free?

Yes. Publishing and viewing are free with no account, and a page published without one lasts 30 days. A free account keeps pages for good and adds PINs. Without an account you can publish 20 pages an hour.

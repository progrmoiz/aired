# HTML Viewer

**Drop an HTML file or paste the code, and it opens right here with its scripts running.** Nothing is uploaded. When it looks right, press Get a link to share it.

Source: https://aired.sh/html-viewer

## At a glance

- **Runs JavaScript, safely** Scripts and charts run in a sandbox that can't reach this site or your account.
- **Looks right when you send it** The link shows your page's title and a picture of it in Slack, WhatsApp and iMessage.
- **Update it, keep the link** Change the page and update it. People with the link see the new version.

## How sharing works

1. Open your page above: drop the file, choose it, or paste the code. Check it at desktop, tablet and phone width.
2. Press **Get a link**. Choose how long it lasts: 1 day, 7 days or 30 days, or never once you sign in (free). Signed in, you can add a PIN if only some people should see it.
3. The link is copied for you. Paste it into Slack, WhatsApp, iMessage or an email. The preview shows the page's title and a picture of it.
4. To change the page, edit it above and press **Update link** while the tab is open. Or keep the update token and change it later.

Pages published without an account are kept out of search engines, and free pages carry a small "Shared with aired" badge in the corner. Made the page with an AI tool? See [sharing a Claude artifact](https://aired.sh/share-claude-artifacts) or [sharing HTML from ChatGPT](https://aired.sh/share-chatgpt-html).

## What the viewer checks

- **Missing files.** If the page points to files next to it, like `./style.css` or `images/logo.png`, the viewer lists them. One HTML file can't bring them along, and aired won't publish a page that points to `./` or `../` paths.
- **Size.** A link holds a page of up to 2 MB, or 10 MB on Pro. The viewer shows the size under the preview.
- **Phone width.** The Phone button shows the page 390 pixels wide, about the width of most phones.

## Sharing a folder with images

The viewer opens one file. If your page comes with a CSS file, scripts or images, publish the folder from a terminal instead:

```
npx aired ./folder
```

It puts the styles, scripts and images inside one page and prints the link. You need Node.js installed. See the [CLI docs](https://aired.sh/docs#cli). You can also ask the AI tool that made the page for "one self-contained HTML file" with the images built in, and open that here.

## Questions

### Is my file uploaded?

No, not while you look at it. Your browser reads the file and shows it in a frame on this page. It's sent to aired only when you press Get a link. If the page loads pictures or scripts from other websites, your browser fetches those, as it would if you opened the file yourself.

### Does it run JavaScript?

Yes. Scripts, charts and canvas drawings run in a sandboxed frame. The sandbox keeps the page away from this site and your aired account, so it can't read your sign-in or your other pages. The shared link runs the page the same way.

### How long do links last?

You choose: 1 day, 7 days or 30 days. Without an account the default is 30 days, and that's the longest; sign in (free) to keep it for good. Without an account you can make 20 links an hour.

### Do viewers need an account?

No. Anyone with the link can open it in any browser, on a phone or a computer. If you add a PIN, they type it first.

### How do I share a folder with images?

Run `npx aired ./folder` in a terminal. It puts the CSS, scripts and images into one page and gives you a link. Or ask the AI tool that made it for one self-contained HTML file and open that here.

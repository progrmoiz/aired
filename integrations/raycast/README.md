# aired for Raycast

Turn any HTML file into a link anyone can open, from Raycast.

[aired](https://aired.sh) hosts the HTML your AI tools make: dashboards from Claude, reports from Claude Code, pages from ChatGPT. Viewers need no account, the link stays the same when you update the page, and links look right when pasted in Slack, WhatsApp and iMessage.

## Commands

- **Publish Selected File**: publishes the HTML or Markdown file selected in Finder, or a folder with an `index.html`. CSS, scripts and images next to the page are put inside it. The link is copied.
- **Publish Clipboard HTML**: publishes the HTML or Markdown on your clipboard, for code copied from Claude or ChatGPT. The link is copied.
- **My aired Links**: the links you published from Raycast, with view counts and how long each one lasts. Copy, open, update from the original file (same link), add to your aired account, or delete.

Give **Publish Selected File** a hotkey in Raycast's settings to publish whatever is selected in Finder with one key press.

## Settings

- **Links last**: 1 day, 7 days (default), 30 days, or never. "Never" needs an API key; without one, links last 30 days.
- **API key** (optional): an `aired_sk_…` key from the aired dashboard. Links then belong to your account, show up in your dashboard, and can last forever.

Without an API key you can publish 20 pages an hour. Each link's update token is kept in Raycast's encrypted local storage, so you can update or delete it later.

## Privacy

The extension sends only the page you publish to aired.sh. Requests identify themselves as `aired-raycast/<version> (darwin)` so aired can count publishes by tool and operating system family. See [aired's privacy policy](https://aired.sh/privacy).

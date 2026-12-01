---
description: Publish a file, a folder or what you just made to a shareable aired link
argument-hint: "[file, folder or what to publish] [--pin 1234] [--ttl 24h]"
---

Publish to aired and give me the link.

What to publish: $ARGUMENTS

1. If that names a file or a folder on disk, publish it with the aired MCP server's `publish_html` tool and its absolute path as `file_path`. A folder needs an `index.html`; its CSS, scripts and images are packed into the page. A `.md` file becomes a clean doc.
2. If it's empty or describes something, publish what we just made in this conversation. Build it as one self-contained HTML file first if it isn't one yet (inline CSS and scripts, no local paths). Ask for a Markdown slide deck with `deck: true` if I asked for slides.
3. Pass a PIN, an expiry or a title if I gave one. Leave the rest at the defaults.
4. Reply with the URL on its own line. Keep the `update_token` and `id` from the result so you can update the same link later instead of making a new one.

If the `publish_html` tool isn't available, run `npx -y aired@1.19.0 <path>` instead; it prints the link. Pages from an anonymous session expire after 7 days. Run `npx aired login` once to keep them in your aired dashboard.

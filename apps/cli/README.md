# aired

```
 █████╗ ██╗██████╗ ███████╗██████╗
██╔══██╗██║██╔══██╗██╔════╝██╔══██╗
███████║██║██████╔╝█████╗  ██║  ██║
██╔══██║██║██╔══██╗██╔══╝  ██║  ██║
██║  ██║██║██║  ██║███████╗██████╔╝
╚═╝  ╚═╝╚═╝╚═╝  ╚═╝╚══════╝╚═════╝
```

**Publish HTML artifacts to shareable URLs instantly.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

---

## Why

AI tools generate beautiful HTML — dashboards, visualizations, reports — but sharing them is broken. You either email raw `.html` files or wrestle with GitHub Pages. Aired gives you `npx aired file.html` → live URL in 2 seconds.

---

## Install

**Instant (no install):**
```bash
npx aired file.html
```

**Global install:**
```bash
npm install -g aired
aired --version
```

> Requires Node.js >= 20

**Claude Code plugin** (the MCP server, the five skills and `/aired:publish` in one step). In Claude Code, type:
```
/plugin install aired --marketplace progrmoiz/aired
```
On Claude Code older than 2.1.275, add the marketplace first: `/plugin marketplace add progrmoiz/aired`, then `/plugin install aired@aired`.

**Claude Desktop extension** (one click, no Node needed): download [aired.mcpb](https://github.com/progrmoiz/aired/releases/latest/download/aired.mcpb) and open it. Claude Desktop shows an **Install** button and an optional field for an API key.

**Every AI tool on this computer:** `npx aired setup --dry-run` shows what it would add to Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Codex and Gemini CLI. More ways, including claude.ai and ChatGPT connectors: https://aired.sh/connect

---

## Quick Start

```bash
# 1. Publish an HTML file
aired dashboard.html

# 2. See it live
# → https://aired.sh/p/abc123

# 3. Update the same URL
aired update abc123 dashboard-v2.html

# A whole site: a folder or .zip with index.html, every file under one link
aired ./dist                  # → https://aired.sh/p/def456/
aired update def456 ./dist    # replaces every file at once
```

Sites leave out hidden files, `node_modules`, symlinks and what `.gitignore` ignores, and take static files only. Free: 20 files and 5 MB; Pro: 500 files and 50 MB. Root paths like `/assets/app.css` in HTML and CSS are made relative so they work under the link.

---

## Commands

### Publishing

| Command | Description |
|---------|-------------|
| `publish [file]` | Publish an HTML or Markdown file, a folder or `.zip` (every file under one link, a multi-file site; `--bundle` inlines a folder into one page instead), or stdin. A project folder (package.json with a build script) is built first: `--build` without asking, `--no-build` never |
| `update <id> <file>` | Update an existing page using the stored token (open tabs reload by themselves). A folder or `.zip` replaces every file of a site at once |
| `watch <path>` | Publish a file or folder (as a site), then update it every time you save it (`--id <id>` for an existing page). A project folder is rebuilt on each save |
| `delete <id>` | Delete a page using the stored token |
| `info <id>` | Show page metadata (title, size, reads, expiry) |
| `pdf <id>` | Download a page as a PDF (`-o, --out <file>`, `--paper a4\|letter`, `--notes` for a deck's speaker notes) |

### Management

| Command | Description |
|---------|-------------|
| `list` | Your pages: id, title, link, last update, views (`--project`, `--limit`; signed out: the pages you have tokens for) |
| `pull <id>` | Download a page's current source to edit and update: `<id>.md` or `<id>.html` (`-o <file>`, `--force`) |
| `restore <id> [version]` | Put an earlier version back. With no version: bring back an expired page published without an account, for another 30 days (within 30 days of its expiry; `--token` if this computer didn't publish it) |
| `setup` | Add aired to Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Codex and Gemini CLI, and the skills to Claude Code (`--dry-run`, `--yes`, `--tool <names>`, `--transport local\|hosted`, `--no-skills`) |
| `tokens` | List stored tokens |
| `tokens prune` | Remove tokens for pages that no longer exist |
| `doctor` | Run diagnostic checks |
| `domain add <hostname>` | Pro: show your pages at your own subdomain, like `share.yourco.com`. Prints the CNAME and TXT records to add |
| `domain status\|remove <hostname>` · `domain list` | Check a custom domain (live once DNS and the certificate are done), remove it, or list yours |
| `domain map <hostname> <path> <id>` · `domain unmap` · `domain root <hostname> <id\|none>` | Which page opens at `https://<hostname>/<path>`, or at the root. Any page also opens at `https://<hostname>/<id>` |

### Publish Options

| Flag | Description |
|------|-------------|
| `-t, --title <title>` | Custom title |
| `-p, --pin <pin>` | PIN-protect the page (needs an account) |
| `--ttl <duration>` | Expiry: `1h`, `24h`, `7d`, `30d` (without an account, `30d` at most) |
| `--permanent` | No expiry (needs an account; signed in, pages are permanent by default) |
| `--reads <n>` | Max read count before page is gone |

---

## Output Modes

| Flag | Output |
|------|--------|
| *(default)* | Human-readable, colored terminal output |
| `--json` | Machine-readable JSON |
| `--quiet` | Suppress stderr, JSON only |
| `--verbose` | Extended detail |

When stdout is piped, JSON output is automatic — no flag needed.

```bash
aired file.html --json
aired file.html | jq .url
echo "<h1>Hi</h1>" | aired --json
```

---

## Configuration

| Source | Priority |
|--------|----------|
| `--api-url <url>` flag | Highest |
| `AIRED_API_URL` env var | Medium |
| Default (`https://aired.sh`) | Lowest |

`AIRED_API_KEY`: an API key (`aired_sk_…`, from **API keys** in the dashboard). When set, every publish, update and delete runs as that account, which suits CI. A set but malformed value is an error, never an anonymous publish.

`AIRED_NO_TIPS=1`: on the Free plan, `aired publish` in a terminal may print one line about what Pro adds (at most once a day, never with `--json` or when the output isn't a terminal). This turns it off.

`AIRED_AGENT=<name>`: a publish run by a known AI coding tool (Claude Code, Cursor, Codex, Gemini CLI, opencode) sends the tool's name, so aired can count which tools people use. Another tool can set its own name here. Nothing else about your computer is sent beyond the OS family and Node version.

Token store: `~/.config/aired/tokens.json` (mode `0600`).

---

## MCP Server

Spawn the MCP server for AI tool integration:

```bash
aired --mcp
```

This starts a stdio MCP server with `publish_html`, `publish_site` (a multi-file site from a files map), `get_page`, `set_options`, `list_versions`, `restore_version`, `check_page`, `export_pdf`, `get_template`, `get_responses`, `update_data`, `send_feedback` and the custom domain tools (`add_domain`, `list_domains`, `domain_status`, `set_domain_page`, `remove_domain`). Configure it in your AI tool's MCP settings, or `claude mcp add aired -- npx aired --mcp`, or let `aired setup` add it to every AI tool on the computer.

---

## Skills

This package ships five agent skills, one folder each under `skills/`: `aired` (the core skill, with its `references/`), `aired-slides`, `aired-dashboard`, `aired-report` and `aired-forms`. Install them for Claude Code with:

```bash
npx skills add progrmoiz/aired -g -a claude-code
```

Or copy them from the package: `cp -R "$(npm root -g)/aired/skills/." ~/.claude/skills/` after `npm install -g aired`. The MCP server also serves each one as a resource: `skill://aired/SKILL.md` and `skill://aired/<name>/SKILL.md`.

---

## AI Agent Integration

Every command outputs structured JSON. Exit codes are consistent:

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | API error |
| 2 | Validation error |
| 3 | Rate limited |

---

## Accounts (optional)

Sign in to manage all your pages in one place.
Anonymous publish still works without an account, but the page lasts 30 days at most and can't have a PIN. Signing in (free) keeps it: `aired login` adds the pages published from that computer to your account. For 30 days after one expires, `aired restore <id>` brings it back for another 30 days.

A free account keeps 25 pages that never expire and 3 with a PIN (past that, publish with `--ttl`, up to a year). **Pro** ($9/month billed yearly, or $12 monthly) removes the aired badge and raises the limits to 10 MB pages, 500 publishes a day, and any number of pages that never expire or have a PIN. Free stays free. See [aired.sh/pricing](https://aired.sh/pricing).

```bash
npx aired login              # browser flow
npx aired login --device     # SSH-friendly fallback
npx aired claim --all        # add your pages to your account (each gets a new token)
npx aired whoami
npx aired logout
```

Session is stored in `~/.config/aired/session.json` (mode 0600).

---

## License

MIT — see [LICENSE](../../LICENSE)

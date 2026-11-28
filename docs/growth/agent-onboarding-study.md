# How Stripe and others get people set up through AI tools, and what aired copies

Checked 2026-11-28 against the public pages linked below. "Agent" here means a coding assistant that can run commands for you (Claude Code, Cursor, Codex, Copilot in VS Code). "MCP server" means the address an AI app connects to so it can use a tool like aired. "Device sign-in" means the terminal shows a short code and you approve it in your browser.

## What Stripe does

1. **A copy-paste prompt.** On [docs.stripe.com/building-with-ai](https://docs.stripe.com/building-with-ai) there's a "Copy prompt" button. The prompt has three numbered steps for the agent (install the CLI, make a test account with `stripe sandbox create`, run `stripe agent setup`), then says what to build. The person pastes it once; the agent does the rest.
2. **One command that sets up every agent.** `stripe agent setup` finds which agents you use (Claude Code, Codex, Cursor) and installs Stripe's plugin, skills and MCP server into each. It has `-y` and `--json` so an agent can run it without questions. ([docs](https://docs.stripe.com/cli/agent/setup))
3. **A plugin per agent.** For Claude Code it bundles the MCP server, 11 skills, two slash commands and hooks that run at session start ([docs](https://docs.stripe.com/agents/plugin)). Install is one line per tool, e.g. `claude plugin install stripe@anthropic-plugin-directory`.
4. **A hosted MCP server with sign-in.** `https://mcp.stripe.com` uses OAuth: the app opens Stripe, you pick which accounts and test accounts it may touch, and it lasts 14 days. The page has a Cursor install link, a VS Code button and copyable commands for Claude Code and Codex. Claude.ai and ChatGPT get a directory listing with a Connect button. ([docs](https://docs.stripe.com/mcp))
5. **CLI sign-in with a code.** `stripe login` shows a pairing code and opens the browser; you check the code matches and choose access to test or live data. When there's no terminal attached, it switches to `--non-interactive`: it prints JSON with the link and code and exits, and a second command (`stripe login --complete <url>`) finishes once you've approved. ([docs](https://docs.stripe.com/cli/login))
6. **No account needed to start.** `stripe sandbox create` gives working test keys without signing up, plus a link to claim the account later. ([docs](https://docs.stripe.com/cli/sandbox), [blog](https://stripe.dev/blog/claimable-sandboxes-frictionless-stripe-accounts-for-agents))

Not confirmed: a "start with an AI tool" choice inside Stripe's sign-up. I found no public page or screenshot of one. The dashboard does tailor its onboarding to what an agent built once a test account is claimed.

## Others that do it well

- **Neon.** The copy prompt is one line: "Set me up for Neon. Fetch https://neon.com/prompts/agent-setup.md and follow it." The hosted file tells the agent to run every command itself; the person only signs in. `npx neon@latest init` does the same from a terminal. ([agent setup](https://neon.com/docs/ai/agent-setup), [init](https://neon.com/docs/cli/init))
- **PostHog.** `npx -y @posthog/wizard@latest` signs you in through the browser, installs the code and can add the MCP server to seven editors. For Claude.ai and ChatGPT it just opens the directory page. ([docs](https://posthog.com/docs/ai-engineering/ai-wizard))
- **Supabase.** A hosted MCP server with OAuth, and a builder on the docs page that fills in the address for you. ([docs](https://supabase.com/docs/guides/ai-tools/mcp))

## What aired already had

| Stripe pattern | aired today |
|---|---|
| Hosted MCP server with sign-in | `https://aired.sh/mcp/account`, with an Add to Claude link on `/connect` |
| Steps for each chat app | `/connect`: Claude, Gemini, Perplexity, Le Chat |
| Skills for agents | `npx skills add progrmoiz/aired -g` (five skills) |
| CLI sign-in with a code | `aired login --device`, approved at `/device` |
| No account needed to start | Anonymous publishing, then `aired claim` |
| Agent-readable docs | `llms.txt`, `llms-full.txt`, "Copy page" menu on docs |

## What this branch adds

1. **A one-time question after first sign-in: "How do you make your pages?"** Chat app → Add to Claude plus the connector address and a link to `/connect`. Coding agent → the setup prompt and that tool's install and sign-in commands. "I'll paste the HTML myself" → the publish box opens. It shows once, for a new account with no pages. The answer is saved on the account (D1 `users.onboarding`, migration 0020), and it can be reopened from the account menu or the AI tools page.
2. **A setup prompt at `https://aired.sh/setup.txt`.** Same idea as Stripe's and Neon's: paste it into any coding agent, and the agent checks Node.js, installs the skills, signs in with the device flow, publishes a test page that deletes itself after a day, and gives you the link. It's shown in the dashboard step, on `/docs` and on `/connect`, and listed in `llms.txt`. A test fails if the copies drift apart. Every command in it was run for real (see the hand-over note).
3. **Clearer CLI sign-in.** `aired login --device` now opens the browser by itself (`--no-browser` to stop that), says what to check and how long it waits, and both sign-in paths end with who you're signed in as and where your pages go. `aired whoami` says "Signed in as @you". The `/device` page talks to coding-agent users too, shows your email next to your handle, and tells new people that signing in makes their account.

## What to skip, and why

- **A Claude Code plugin and a .mcpb file.** Parked by the owner. Skills plus the CLI cover the same ground for now.
- **Test and live labels.** Stripe needs them because test money and real money look alike. aired has one kind of page, so there's nothing to label.
- **Picking accounts at sign-in.** Stripe lets you choose accounts and sandboxes. aired accounts don't have sub-accounts yet; workspaces may change that.
- **Human approval links for risky actions.** Stripe asks a person to approve refunds in the dashboard. Nothing in aired is that risky yet.

## Bigger ideas for later (not built)

- **`aired setup`: one command that sets up every agent.** Like `stripe agent setup` and `neon init`: find Claude Code, Cursor, Codex and VS Code, install the skills for each, then sign in. `-y` and `--json` for agents. About half a day, plus docs.
- **Sign-in that doesn't block an agent's terminal.** Stripe's `--non-interactive` mode prints the link and code as JSON and exits; a second command finishes after approval. aired's device sign-in waits up to 15 minutes in one command, which some agents can't show until it ends (the prompt tells them to run it in the background). Needs a small CLI change and no server change.
- **A one-line prompt that fetches the steps.** Neon's "Fetch this URL and follow it" keeps the prompt tiny and always current. `setup.txt` already works this way if an agent can fetch web pages; worth A/B testing the short version on `/connect`.
- **One-click installs for editors.** A Cursor install link and a VS Code button on `/docs#mcp` for `https://aired.sh/mcp/account`. Cursor's link format had a reported break in August 2026, so test it first.
- **Directory listings.** Claude's connector directory and ChatGPT's apps would turn our step lists into one Connect button. Waiting on the owner's own accounts.
- **Count the answers.** The saved choice per account tells us how people make pages. A small admin count (chat / agent / paste / skip) would show which path to polish next.

# Release automation: one-time setup

After this, a release is: bump, commit, push a tag. GitHub Actions
(`.github/workflows/release.yml`) then tests everything, publishes to npm and
the MCP registry, and makes the GitHub release with `aired.mcpb` attached. No
npm token, no `mcp-publisher login` device code.

You do the steps below once. Nothing here has been switched on yet.

## 1. npm: trust the workflow (2 minutes)

1. Open https://www.npmjs.com/package/aired/access (signed in as the package owner).
2. Find **Trusted Publisher** and click **GitHub Actions**.
3. Fill in exactly (case matters):
   - Organization or user: `progrmoiz`
   - Repository: `aired`
   - Workflow filename: `release.yml`
   - Environment name: `release`
   - Allowed actions: tick **npm publish** (newer configs only allow staged publishes until you tick it).
4. Click **Set up connection**.

Later, after the first automated release works: on the same page, under
**Publishing access**, pick **Require two-factor authentication and disallow
tokens**. That turns off the npm tokens that keep expiring. Leave it until the
workflow has published once, so you can still publish by hand if the first run fails.

## 2. GitHub: the `release` environment (2 minutes)

The npm job runs in an environment called `release`. GitHub creates it on the
first run if it doesn't exist, but set it up first so a publish waits for you:

1. https://github.com/progrmoiz/aired/settings/environments → **New environment** → name it `release` → **Configure environment**.
2. Tick **Required reviewers**, add yourself (`progrmoiz`), **Save protection rules**. Each release then waits for one click on **Review deployments** before it publishes to npm.
3. Under **Deployment branches and tags**, pick **Selected branches and tags** → **Add deployment branch or tag rule** → Ref type **Tag** → `aired-v*`. Add a second rule for `v*`.

Optional: https://github.com/progrmoiz/aired/settings/rules → **New ruleset** →
**New tag ruleset**, target `aired-v*` and `v*`, tick **Restrict creations**, so
only you can push release tags.

Nothing else on GitHub needs changing: the workflow asks for the permissions it
needs (`id-token: write` for npm and the registry, `contents: write` only for the
job that makes the GitHub release).

## 3. MCP registry: nothing to do

`mcp-publisher login github-oidc` gives the workflow the `io.github.progrmoiz/*`
namespace because the repo belongs to `progrmoiz`. No secret, no device code.

## 4. The first run

1. Merge this branch into main.
2. 1.18.0 isn't on npm, the registry or GitHub releases yet, so release it with the new flow. On main:
   ```bash
   node scripts/bump-version.mjs --check 1.18.0
   git tag aired-v1.18.0
   git push origin aired-v1.18.0
   ```
3. Open https://github.com/progrmoiz/aired/actions/workflows/release.yml. The **Check versions, test, build aired.mcpb** job runs first (about 5 minutes).
4. **Publish to npm** waits for you: click **Review deployments** → tick `release` → **Approve and deploy**.
5. Check it worked:
   - https://www.npmjs.com/package/aired shows 1.18.0 with a **Provenance** badge
   - https://registry.modelcontextprotocol.io/v0.1/servers/io.github.progrmoiz%2Faired/versions/1.18.0 answers
   - https://github.com/progrmoiz/aired/releases/tag/aired-v1.18.0 has `aired.mcpb` attached
6. Deploy aired.sh as usual (Actions → CI → Run workflow on main, tick deploy) so the hosted MCP server reports 1.18.0 too. The release workflow doesn't deploy.

If a job fails, fix it and click **Re-run failed jobs**. Steps that already
finished are skipped: npm and the registry are checked for the version first,
and an existing GitHub release just gets `aired.mcpb` uploaded again.

## Every release after that

```bash
node scripts/bump-version.mjs minor     # or patch, major, or 1.19.0
git commit -am "Release 1.19.0: ..."
git push origin main
git tag aired-v1.19.0 && git push origin aired-v1.19.0
```

The bump script sets the version in `apps/cli/package.json`, `server.json`,
`apps/worker/src/routes/mcp.ts`, `plugins/aired/.claude-plugin/plugin.json` and
the `docs-agent-tools` test, and copies `apps/cli/skills` into the Claude Code
plugin. The workflow refuses a tag whose version doesn't match all of them, or
that isn't on main. Tags like `v1.19.0` work too; `aired-v…` keeps the release
list in one series. A version with a dash (`1.19.0-beta.1`) publishes to npm as
`next` and makes a GitHub pre-release.

## What each install path uses

| Where | What it installs | Updates |
|---|---|---|
| Claude Code plugin | `plugins/aired` from this repo's main branch: `npx -y aired@latest --mcp`, the skills, `/aired:publish` | MCP server: every start (`@latest`). Skills and command: when the plugin version changes (each release) and the user updates the marketplace |
| Claude Desktop extension | `aired.mcpb` from the latest GitHub release | When the user installs a newer `.mcpb` |
| `npx aired setup`, skills, connectors | as before | as before |

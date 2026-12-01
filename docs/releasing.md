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

Leave publishing access as it is for now, so you can still publish by hand if
the first run fails. Step 5 turns tokens off right after it works.

## 2. GitHub: the `release` environment (2 minutes)

The npm and MCP registry jobs run in an environment called `release`. GitHub
creates it on the first run if it doesn't exist, but set it up first so a
publish waits for you:

1. https://github.com/progrmoiz/aired/settings/environments → **New environment** → name it `release` → **Configure environment**.
2. Tick **Required reviewers**, add yourself (`progrmoiz`), **Save protection rules**. Each release then waits for you before it publishes. The npm and registry jobs wait at the same time, so one **Review deployments** click approves both.
3. Under **Deployment branches and tags**, pick **Selected branches and tags** → **Add deployment branch or tag rule** → Ref type **Tag** → `aired-v*`. Add a second rule for `v*`.

Nothing else on GitHub needs changing: the workflow asks for the permissions it
needs. Only three jobs can get an OIDC token (npm, registry, and the one that
signs `aired.mcpb`'s provenance), and none of them installs dependencies or runs
repo code. The npm tarball and `aired.mcpb` are built in a separate job with install scripts off.
`contents: write` is only on the job that makes the GitHub release.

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
3. Open https://github.com/progrmoiz/aired/actions/workflows/release.yml. The **Check versions and test** job runs first (about 5 minutes), then **Build the npm tarball and aired.mcpb**.
4. **Publish to npm** and **Publish to the MCP registry** wait for you: click **Review deployments** → tick `release` → **Approve and deploy**.
5. Check it worked:
   - https://www.npmjs.com/package/aired shows 1.18.0 with a **Provenance** badge
   - https://registry.modelcontextprotocol.io/v0.1/servers/io.github.progrmoiz%2Faired/versions/1.18.0 answers
   - https://github.com/progrmoiz/aired/releases/tag/aired-v1.18.0 has `aired.mcpb` attached, with its SHA-256 in the notes, and `gh attestation verify aired.mcpb -R progrmoiz/aired` passes on the download
6. Deploy aired.sh as usual (Actions → CI → Run workflow on main, tick deploy) so the hosted MCP server reports 1.18.0 too. The release workflow doesn't deploy.

## 5. Right after the first release works

Do these two as soon as step 4 is green. Until then, a leaked npm token or a
tag pushed by anyone with write access could still publish.

1. **npm, turn off tokens:** https://www.npmjs.com/package/aired/access → **Publishing access** → **Require two-factor authentication and disallow tokens** → **Update Package Settings**. From then on only this workflow (and you with 2FA) can publish. No more expiring tokens.
2. **GitHub, protect release tags:** https://github.com/progrmoiz/aired/settings/rules → **New ruleset** → **New tag ruleset**. Name it `release tags`, Enforcement **Active**, **Add target** → **Include by pattern** → `aired-v*`, and again for `v*`. Tick **Restrict creations**, **Restrict updates** and **Restrict deletions**, add yourself under **Bypass list**, **Create**. Only you can push or move a release tag.

## If a job fails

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
`apps/worker/src/routes/mcp.ts`, `plugins/aired/.claude-plugin/plugin.json`
(its version and the `aired@<version>` the plugin runs), the `npx aired@<version>`
line in `plugins/aired/commands/publish.md` and the `docs-agent-tools` test, and
copies `apps/cli/skills` into the Claude Code plugin. Push the tag right after
the bump reaches main: the plugin on main already points at the new npm
version, which only exists once the workflow has published it. The workflow refuses a tag whose version doesn't match all of them, or
that isn't on main. Tags like `v1.19.0` work too; `aired-v…` keeps the release
list in one series. A version with a dash (`1.19.0-beta.1`) publishes to npm as
`next` and makes a GitHub pre-release.

## What each install path uses

| Where | What it installs | Updates |
|---|---|---|
| Claude Code plugin | `plugins/aired` from this repo's main branch: `npx -y aired@<version> --mcp` (pinned by the bump script), the skills, `/aired:publish` | When the plugin version changes (each release) and the user updates the marketplace |
| Claude Desktop extension | `aired.mcpb` from the latest GitHub release | When the user installs a newer `.mcpb` |
| `npx aired setup`, skills, connectors | as before | as before |

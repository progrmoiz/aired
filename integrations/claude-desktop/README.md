# aired for Claude Desktop

`manifest.json` and `icon.png` here are the source of `aired.mcpb`, the one-click
Claude Desktop extension (an [MCP Bundle](https://github.com/modelcontextprotocol/mcpb)).
The bundle runs aired's local MCP server (`apps/mcp`, the same one as
`npx aired --mcp`) on the Node that ships with Claude Desktop.

Build it from the repo root:

```bash
pnpm build:mcpb
```

That builds the CLI, copies `apps/cli/dist/mcp.cjs` in as `server/index.cjs`,
sets the version from `apps/cli/package.json`, fills `tools` from the server's
own `tools/list`, validates the manifest and packs `apps/cli/dist/aired.mcpb`.
The release workflow attaches it to each GitHub release, so the latest is always
at https://github.com/progrmoiz/aired/releases/latest/download/aired.mcpb.

Don't edit `version` or `tools` in `manifest.json`; the build writes them.

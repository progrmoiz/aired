#!/usr/bin/env node
// Builds aired.mcpb, the one-click Claude Desktop extension, from
// integrations/claude-desktop and the CLI's bundled MCP server.
//
//   node scripts/build-mcpb.mjs              build the CLI first, then pack
//   node scripts/build-mcpb.mjs --no-build   use the existing apps/cli/dist/mcp.cjs
//
// Writes apps/cli/dist/aired.mcpb (not part of the npm package's files).
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './sync-plugin-skills.mjs'

// @anthropic-ai/mcpb is a root devDependency, pinned in pnpm-lock.yaml, so the
// packer can't change under us or be fetched at build time.
const MCPB = join(ROOT, 'node_modules/.bin/mcpb')
const SRC = join(ROOT, 'integrations/claude-desktop')
const DIST = join(ROOT, 'apps/cli/dist')
const STAGE = join(DIST, 'mcpb')
const OUT = join(DIST, 'aired.mcpb')

const run = (cmd, args, cwd = ROOT) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })

if (!process.argv.includes('--no-build')) {
  run('pnpm', ['--filter', '@aired/core', 'build'])
  run('pnpm', ['--filter', 'aired', 'build'])
}
const server = join(DIST, 'mcp.cjs')
if (!existsSync(server)) throw new Error('apps/cli/dist/mcp.cjs is missing. Run without --no-build.')
if (!existsSync(MCPB)) throw new Error('node_modules/.bin/mcpb is missing. Run pnpm install at the repo root.')

/** The server's own tool list, so the manifest can't drift from the code. */
function listTools(entry) {
  return new Promise((resolve, reject) => {
    // An empty key and no HOME session: the same start-up as a fresh install.
    const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH, HOME: STAGE, AIRED_API_KEY: '' }, stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('The MCP server did not answer tools/list in 15s')) }, 15000)
    child.stdout.on('data', (d) => {
      buf += d
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id === 2) {
          clearTimeout(timer)
          child.kill()
          if (msg.error) return reject(new Error(`tools/list failed: ${msg.error.message}`))
          return resolve(msg.result.tools)
        }
      }
    })
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n')
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'build-mcpb', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  })
}

/** The first sentence of a tool description: the manifest's list is a summary. */
const firstSentence = (s) => (s.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? s).slice(0, 300)

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(STAGE, 'server'), { recursive: true })
copyFileSync(server, join(STAGE, 'server/index.cjs'))
copyFileSync(join(SRC, 'icon.png'), join(STAGE, 'icon.png'))
copyFileSync(join(ROOT, 'LICENSE'), join(STAGE, 'LICENSE'))

const version = JSON.parse(readFileSync(join(ROOT, 'apps/cli/package.json'), 'utf8')).version
const manifest = JSON.parse(readFileSync(join(SRC, 'manifest.json'), 'utf8'))
manifest.version = version
manifest.tools = (await listTools(join(STAGE, 'server/index.cjs'))).map((t) => ({ name: t.name, description: firstSentence(t.description ?? t.title ?? t.name) }))
if (manifest.tools.length === 0) throw new Error('The MCP server listed no tools')
writeFileSync(join(STAGE, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

run(MCPB, ['validate', join(STAGE, 'manifest.json')])
rmSync(OUT, { force: true })
run(MCPB, ['pack', STAGE, OUT])
console.log(`Built ${OUT} — aired ${version}, ${manifest.tools.length} tools, ${(statSync(OUT).size / 1024).toFixed(0)} KB`)

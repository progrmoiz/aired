import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { recipientLinksNeedPro, tipLine, tipsOff, wantTip } from '../src/lib/upgrade-tip.ts'

const PROMPT = { place: 'cli', text: 'Pro shows who opened it, for how long and which slides ($9 a month billed yearly, or $12 monthly).', url: 'https://aired.sh/go/pro?from=cli' }

test('the tip is asked for only for human output with tips on; AIRED_NO_TIPS turns it off', () => {
  assert.equal(wantTip(true, {}), true)
  assert.equal(wantTip(false, {}), false, '--json, --quiet or not a terminal')
  for (const v of ['1', 'true', 'yes', 'YES']) assert.equal(tipsOff({ AIRED_NO_TIPS: v }), true, v)
  for (const v of ['', '0', 'false', 'no']) assert.equal(tipsOff({ AIRED_NO_TIPS: v }), false, v)
  assert.equal(wantTip(true, { AIRED_NO_TIPS: '1' }), false)
})

test('tipLine prints the server line once, without control codes; anything else prints nothing', () => {
  assert.equal(tipLine(PROMPT), `${PROMPT.text} ${PROMPT.url}  (AIRED_NO_TIPS=1 hides this)`)
  assert.equal(tipLine({ ...PROMPT, text: 'Pro \u001b[2Jhi‮' }), `Pro [2Jhi ${PROMPT.url}  (AIRED_NO_TIPS=1 hides this)`)
  for (const bad of [undefined, null, 'x', {}, { ...PROMPT, place: 'mcp' }, { ...PROMPT, url: 'javascript:alert(1)' }, { ...PROMPT, text: 3 }]) assert.equal(tipLine(bad), null)
})

test('recipientLinksNeedPro explains the feature and the price', () => {
  assert.match(recipientLinksNeedPro('https://aired.sh/pricing?ref=x'), /Free includes 1 recipient link per page.*their own link.*which slides\. Pro is \$9 a month billed yearly, or \$12 monthly: https:\/\/aired\.sh\/pricing\?ref=x$/)
  assert.match(recipientLinksNeedPro(null), /\$12 monthly\.$/)
})

async function withFakeApi(run: (url: string, seen: Array<{ prompt: string | undefined }>) => Promise<void>) {
  const seen: Array<{ prompt: string | undefined }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    await read(req)
    const asked = req.headers['x-aired-prompt'] as string | undefined
    seen.push({ prompt: asked })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'pg', url: 'https://aired.sh/p/pg', update_token: 'at_x', expiresAt: null, version: 1, upgrade: { reason: 'badge', url: 'https://aired.sh/pricing?ref=publish' }, ...(asked === 'cli' ? { prompt: PROMPT } : {}) }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

/** Run the built CLI; `tty` makes it believe stdout is a terminal (human output). */
function cli(args: string[], env: Record<string, string>, tty: boolean): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'aired-tty-'))
  const preload = join(dir, 'tty.cjs')
  writeFileSync(preload, 'process.stdout.isTTY = true\n')
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [...(tty ? ['-r', preload] : []), bin, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired publish: one quiet line in a terminal; never with --json, never with AIRED_NO_TIPS, and the badge line is gone', async () => {
  await withFakeApi(async (url, seen) => {
    const home = mkdtempSync(join(tmpdir(), 'aired-home-'))
    const file = join(home, 'page.html')
    writeFileSync(file, '<!doctype html><title>Hi</title><h1>Hi</h1>')
    const env = { HOME: home, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' }

    const human = await cli(['publish', file], env, true)
    assert.equal(human.code, 0, human.stderr)
    assert.equal(seen.at(-1)!.prompt, 'cli')
    const lines = human.stdout.split('\n').filter((l) => l.includes('who opened it'))
    assert.deepEqual(lines, [`${PROMPT.text} ${PROMPT.url}  (AIRED_NO_TIPS=1 hides this)`])
    assert.doesNotMatch(human.stdout, /Remove the badge/)

    const json = await cli(['publish', file, '--json'], env, true)
    assert.equal(json.code, 0, json.stderr)
    assert.equal(seen.at(-1)!.prompt, undefined, '--json never asks')
    const parsed = JSON.parse(json.stdout) as Record<string, unknown>
    assert.equal(parsed['prompt'], undefined)
    assert.doesNotMatch(json.stdout + json.stderr, /who opened it/)

    const piped = await cli(['publish', file], env, false)
    assert.equal(seen.at(-1)!.prompt, undefined, 'not a terminal: JSON output, no ask')
    assert.doesNotMatch(piped.stdout, /who opened it/)

    const off = await cli(['publish', file], { ...env, AIRED_NO_TIPS: '1' }, true)
    assert.equal(off.code, 0, off.stderr)
    assert.equal(seen.at(-1)!.prompt, undefined, 'AIRED_NO_TIPS never asks')
    assert.doesNotMatch(off.stdout, /who opened it/)
  })
})

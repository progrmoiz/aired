import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentHeaders } from '../src/lib/agent.ts'

test('names the AI tool running the command, or nothing', () => {
  assert.deepEqual(agentHeaders({}), {})
  assert.deepEqual(agentHeaders({ CLAUDECODE: '1' }), { 'X-Aired-Agent': 'claude-code' })
  assert.deepEqual(agentHeaders({ CODEX_SANDBOX: 'seatbelt' }), { 'X-Aired-Agent': 'codex' })
  assert.deepEqual(agentHeaders({ CURSOR_AGENT: '' }), {})
  assert.deepEqual(agentHeaders({ CLAUDECODE: '1', AIRED_AGENT: 'my-bot' }), { 'X-Aired-Agent': 'my-bot' })
  assert.deepEqual(agentHeaders({ AIRED_AGENT: 'bad\r\nX-Evil: 1' }), {}, 'never a header break')
})

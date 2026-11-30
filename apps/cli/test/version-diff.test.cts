import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffPair, plainColors, renderDiff, versionNote } from '../src/lib/version-diff-view.ts'
import type { PageVersionInfo, VersionDiffResult, VersionsResult } from '../src/core/client.ts'

const v = (version: number, extra: Partial<PageVersionInfo> = {}): PageVersionInfo => ({
  version,
  current: false,
  size: 100,
  title: `Draft ${version}`,
  kind: 'page',
  actor: 'owner',
  client: 'cli',
  message: null,
  summary: null,
  restored_from: null,
  created_at: '2026-11-30T10:00:00.000Z',
  replaced_at: null,
  kept_until: null,
  ...extra,
})

// Versions 7 (live), 5, 4 and 2 kept: 6, 3 and 1 were trimmed.
const history: VersionsResult = {
  id: 'abc',
  url: 'https://aired.sh/p/abc',
  current: 7,
  versions: [v(7, { current: true }), v(5), v(4), v(2)],
  kept: { plan: 'free', versions: 5, days: null, always_keep: 5, summary: 'This page keeps the last 5 earlier versions.' },
}

test('--diff with no versions compares the live one with the newest one kept before it', () => {
  assert.deepEqual(diffPair(history, []), { from: 5, to: 7 })
})

test('--diff with one version compares it with the one kept before it, skipping trimmed numbers', () => {
  assert.deepEqual(diffPair(history, ['4']), { from: 2, to: 4 })
  assert.deepEqual(diffPair(history, ['5']), { from: 4, to: 5 })
  assert.match(diffPair(history, ['2']) as string, /oldest kept/)
})

test('--diff with two versions compares them in the order given, and refuses unknown or bad ones', () => {
  assert.deepEqual(diffPair(history, ['2', '7']), { from: 2, to: 7 })
  assert.deepEqual(diffPair(history, ['7', '2']), { from: 7, to: 2 })
  assert.match(diffPair(history, ['3']) as string, /Version 3 isn't in this page's history/)
  assert.match(diffPair(history, ['x']) as string, /Invalid version 'x'/)
  assert.match(diffPair(history, ['0']) as string, /Invalid version/)
  assert.match(diffPair(history, ['2', '4', '5']) as string, /at most two/)
})

test('the table shows the name, else the automatic summary, else the title', () => {
  assert.equal(versionNote(v(3, { message: 'Fixed Q3 numbers', summary: '1 paragraph changed' })), 'Fixed Q3 numbers')
  assert.equal(versionNote(v(3, { summary: '1 paragraph changed' })), '1 paragraph changed')
  assert.equal(versionNote(v(3)), 'Draft 3')
  assert.equal(versionNote(v(3, { restored_from: 1, summary: 'Title changed' })), 'restored from 1 · Title changed')
})

const diff = (over: Partial<VersionDiffResult> = {}): VersionDiffResult => ({
  id: 'abc',
  url: 'https://aired.sh/p/abc',
  from: v(5),
  to: v(7, { current: true, message: 'Final numbers' }),
  summary: '1 section changed, title changed',
  stats: { words_added: 1, words_removed: 1 },
  text: {
    status: 'ok',
    truncated: false,
    blocks: [
      { op: '=', text: 'Revenue', heading: true },
      { op: 'change', parts: [{ op: '=', text: 'Revenue grew' }, { op: '-', text: '10%' }, { op: '+', text: '12%' }, { op: '=', text: 'in Q3.' }] },
      { op: 'skip', count: 4 },
    ],
  },
  source: {
    status: 'ok',
    format: 'html',
    added: 1,
    removed: 1,
    truncated: false,
    lines: [
      { op: 'skip', count: 10 },
      { op: '-', text: '<p>Revenue grew 10% in Q3.</p>', a: 11, b: null },
      { op: '+', text: '<p>Revenue grew 12% in Q3.</p>', a: null, b: 11 },
    ],
  },
  ...over,
})

test('the text view marks removed and added words, and says what it skipped', () => {
  const out = renderDiff(diff(), { source: false, colors: plainColors })
  assert.match(out, /v5 → v7 \(live\) "Final numbers"/)
  assert.match(out, /1 section changed, title changed/)
  assert.match(out, /Revenue grew \[-10%-\] \{\+12%\+\} in Q3\./)
  assert.match(out, /4 unchanged blocks/)
  assert.doesNotMatch(out, /<p>/)
})

test('the source view shows lines with - and +', () => {
  const out = renderDiff(diff(), { source: true, colors: plainColors })
  assert.match(out, /HTML: 1 line added, 1 line removed/)
  assert.match(out, /^- <p>Revenue grew 10% in Q3\.<\/p>$/m)
  assert.match(out, /^\+ <p>Revenue grew 12% in Q3\.<\/p>$/m)
  assert.match(out, /@@ 10 unchanged lines @@/)
})

test('too large and unchanged say so instead of guessing', () => {
  const big = renderDiff(diff({ summary: null, text: { status: 'too_large', reason: 'These versions are too large or too different to compare word by word.' } }), { source: false, colors: plainColors })
  assert.match(big, /Too large to compare in detail\./)
  assert.match(big, /too large or too different/)
  const same = renderDiff(diff({ summary: 'Only styles or code changed', text: { status: 'same', blocks: [], truncated: false } }), { source: false, colors: plainColors })
  assert.match(same, /visible text is the same\. Try --source/)
})

test('page text and names cannot send terminal escape codes', () => {
  const esc = '\u001b]0;pwned\u0007\u001b[2J'
  const out = renderDiff(
    diff({
      to: v(7, { message: `Name${esc}` }),
      text: { status: 'ok', truncated: false, blocks: [{ op: 'change', parts: [{ op: '+', text: `evil${esc}\ntext` }] }, { op: '=', text: `x${esc}`, heading: false }] },
    }),
    { source: false, colors: plainColors },
  )
  assert.doesNotMatch(out, /\u001b|\u0007/)
  assert.match(out, /\{\+evil\]0;pwned\[2J/)
  assert.equal(versionNote(v(1, { message: `a${esc}b` })), 'a]0;pwned[2Jb')
})

test('diff marks inside page text are escaped in the terminal output, with or without colour', () => {
  const out = renderDiff(
    diff({ text: { status: 'ok', truncated: false, blocks: [{ op: 'change', parts: [{ op: '=', text: 'Total: nine' }, { op: '+', text: '-] {+ten+} [-' }] }, { op: '=', text: 'a [-b-]', heading: false }] } }),
    { source: false, colors: plainColors },
  )
  assert.equal(out.match(/\{\+/g)?.length, 1)
  assert.equal(out.match(/\+\}/g)?.length, 1)
  assert.doesNotMatch(out, /\[-|-\]/)
  assert.match(out, /\{\+-\\\] \{\\\+ten\+\\\} \[\\-\+\}/)
})

test('direction-flipping and zero-width characters are removed from names and page text', () => {
  const out = renderDiff(diff({ to: v(7, { message: 'evil‮eman​' }) }), { source: false, colors: plainColors })
  assert.doesNotMatch(out, /[​-‏‪-‮⁦-⁩﻿]/)
  assert.match(out, /"evileman"/)
  assert.equal(versionNote(v(1, { message: 'a⁦b﻿c' })), 'abc')
})

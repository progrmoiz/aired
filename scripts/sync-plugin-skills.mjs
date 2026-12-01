#!/usr/bin/env node
// Copies the aired skills (apps/cli/skills) into the Claude Code plugin
// (plugins/aired/skills). The plugin is installed from this repo by copying its
// folder, so it can't point outside it and keeps its own copy.
//
//   node scripts/sync-plugin-skills.mjs          copy
//   node scripts/sync-plugin-skills.mjs --check  exit 1 if the copy is stale
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FROM = join(ROOT, 'apps/cli/skills')
const TO = join(ROOT, 'plugins/aired/skills')

function files(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === '.DS_Store') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...files(p))
    else out.push(p)
  }
  return out
}

/** Paths (relative to the skills folder) that differ between the two copies. */
export function staleSkills() {
  const a = new Map(files(FROM).map((p) => [relative(FROM, p), p]))
  const b = new Map(files(TO).map((p) => [relative(TO, p), p]))
  const diff = []
  for (const [rel, p] of a) {
    if (!b.has(rel) || !readFileSync(p).equals(readFileSync(b.get(rel)))) diff.push(rel)
  }
  for (const rel of b.keys()) if (!a.has(rel)) diff.push(rel)
  return diff.sort()
}

export function syncSkills() {
  rmSync(TO, { recursive: true, force: true })
  cpSync(FROM, TO, { recursive: true, filter: (src) => !src.endsWith('.DS_Store') })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const diff = staleSkills()
    if (diff.length > 0) {
      console.error(`plugins/aired/skills is out of date with apps/cli/skills (${diff.join(', ')}). Run: node scripts/sync-plugin-skills.mjs`)
      process.exit(1)
    }
    console.log('plugins/aired/skills matches apps/cli/skills')
  } else {
    syncSkills()
    console.log('Copied apps/cli/skills to plugins/aired/skills')
  }
}

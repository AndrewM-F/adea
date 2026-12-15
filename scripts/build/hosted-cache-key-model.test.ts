// The hosted Actions cache keys as executable properties (adea-ai/adea#1565).
//
// Hosted keys are workflow strings, and reuse comes from a prefix restore.
// This file renders the current lane's own key templates, read from
// the workflow file, and runs them through a model of the documented cache lookup: an exact key match
// first, then, for each restore key in order, the most recently created entry whose key starts with that
// restore key.
//
// What this is, and is not:
//   - It qualifies the key *design* offline. The hosted lookup itself, the upload and restore transport,
//     eviction and size limits are not exercised, and no hosted run takes part.
//   - A prefix restore can bring back a directory that is stale for the current source. That is safe only
//     because the Vite+ client validates every entry against its own input fingerprint, which the local
//     real-client cases in `cache-reuse-qualification.test.ts` qualify ("the directory decides only which
//     entries are visible, never whether an entry is valid"). The cases below say which fallback is the
//     one that crosses a lockfile change; they do not claim that crossing is harmless on its own.
//   - The validation readers' keys are made by the pinned Code Foundry setup action in another repository.
//     That action is not read at test time. `FOUNDRY_READER` below restates how it builds its namespace and
//     restore keys, from `.github/actions/setup/action.yml` at the tag the repository pins
//     (`.github/code-foundry.yml` `runtime_ref`), and the last test fails when that pin moves, so a new
//     action version has to be read again before this model is trusted.
import { describe, expect, test } from 'bun:test'

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const workflow = readFileSync(
  join(root, 'scripts/fixtures/retired-github-workflows/task-cache-qualification.yml'),
  'utf8'
)
const foundryConfig = readFileSync(join(root, '.github/code-foundry.yml'), 'utf8')
const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  engines: { node: string }
  packageManager: string
  devDependencies?: Record<string, string>
  dependencies?: Record<string, string>
}

type Context = {
  os: string
  arch: string
  hash: string
  runId: string
  runAttempt: string
}

/** Renders `${{ … }}` expressions; any expression it does not know is an error, so drift cannot pass. */
function render(template: string, context: Context): string {
  return template.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_match, expression: string) => {
    switch (expression) {
      case 'runner.os':
        return context.os
      case 'runner.arch':
        return context.arch
      case 'github.run_id':
        return context.runId
      case 'github.run_attempt':
        return context.runAttempt
      default:
        if (/^hashFiles\(.*\)$/.test(expression)) return context.hash
        throw new Error(`cache key expression the model does not know: ${expression}`)
    }
  })
}

/** The lines of one named step, up to the next step of the same job. */
function stepLines(name: string): string[] {
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  if (start < 0) throw new Error(`no step named ${name}`)
  const indent = lines[start].search(/\S/)
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() !== '' && line.search(/\S/) <= indent) break
    end += 1
  }
  return lines.slice(start, end)
}

function stepKey(name: string): string {
  const line = stepLines(name).find((candidate) => /^\s+key:\s/.test(candidate))
  if (!line) throw new Error(`step ${name} has no key`)
  return line.replace(/^\s+key:\s*/, '').trim()
}

function stepRestoreKeys(name: string): string[] {
  const lines = stepLines(name)
  const at = lines.findIndex((candidate) => /^\s+restore-keys:\s*\|\s*$/.test(candidate))
  if (at < 0) throw new Error(`step ${name} has no restore-keys block`)
  const indent = lines[at].search(/\S/)
  const keys: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') continue
    if (line.search(/\S/) <= indent) break
    keys.push(line.trim())
  }
  return keys
}

type Entry = { key: string; createdAt: number }

/** The documented lookup: exact match, then each restore key in order, newest matching entry first. */
function lookup(entries: Entry[], primary: string, restoreKeys: string[]): string | null {
  const exact = entries.find((entry) => entry.key === primary)
  if (exact) return exact.key
  for (const prefix of restoreKeys) {
    const matches = entries
      .filter((entry) => entry.key.startsWith(prefix))
      .toSorted((a, b) => b.createdAt - a.createdAt)
    if (matches.length > 0) return matches[0]!.key
  }
  return null
}

const baseContext: Context = {
  os: 'Linux',
  arch: 'X64',
  hash: 'a'.repeat(64),
  runId: '1001',
  runAttempt: '1',
}

const RESTORE_STEP = 'Restore production task cache'
const READERS_STEP = 'Save qualified tasks for validation readers'

const primaryOf = (context: Context) => render(stepKey(RESTORE_STEP), context)
const restoreKeysOf = (context: Context) =>
  stepRestoreKeys(RESTORE_STEP).map((key) => render(key, context))

describe('the qualification lane’s own key under a prefix restore', () => {
  test('a new run of the same identity misses its own key and restores the previous run’s entry', () => {
    const previous = primaryOf({ ...baseContext, runId: '1001' })
    const next = { ...baseContext, runId: '1002' }
    expect(primaryOf(next)).not.toBe(previous)
    const matched = lookup([{ key: previous, createdAt: 1 }], primaryOf(next), restoreKeysOf(next))
    expect(matched).toBe(previous)
  })

  test('the newest entry of the identity wins among several', () => {
    const older = primaryOf({ ...baseContext, runId: '1001' })
    const newer = primaryOf({ ...baseContext, runId: '1002' })
    const next = { ...baseContext, runId: '1003' }
    expect(
      lookup(
        [
          { key: older, createdAt: 1 },
          { key: newer, createdAt: 2 },
        ],
        primaryOf(next),
        restoreKeysOf(next)
      )
    ).toBe(newer)
  })

  test('every run and every attempt writes a key of its own, so no entry is ever overwritten', () => {
    const keys = [
      primaryOf({ ...baseContext, runId: '1001', runAttempt: '1' }),
      primaryOf({ ...baseContext, runId: '1001', runAttempt: '2' }),
      primaryOf({ ...baseContext, runId: '1002', runAttempt: '1' }),
    ]
    expect(new Set(keys).size).toBe(keys.length)
    // The save step publishes the key the restore step computed, not a second spelling of it.
    const save = stepLines('Save production task cache').join('\n')
    expect(save).toContain('${{ steps.cache.outputs.cache-primary-key }}')
  })

  test('a changed lockfile or build config restores nothing', () => {
    const saved = primaryOf({ ...baseContext, hash: 'a'.repeat(64) })
    const changed = { ...baseContext, hash: 'b'.repeat(64), runId: '1002' }
    expect(lookup([{ key: saved, createdAt: 1 }], primaryOf(changed), restoreKeysOf(changed))).toBe(
      null
    )
  })

  test('a hash that is the start of another cannot reach it: the trailing dash is the boundary', () => {
    // The entry was saved under the longer hash; the lookup runs under the shorter one.
    const saved = primaryOf({ ...baseContext, hash: 'abcd' })
    const shorter = { ...baseContext, hash: 'abc', runId: '1002' }
    expect(lookup([{ key: saved, createdAt: 1 }], primaryOf(shorter), restoreKeysOf(shorter))).toBe(
      null
    )
    // Control: the same restore key without its trailing dash would reach the longer hash's entry,
    // so the dash is what keeps the two identities apart.
    const withoutDash = restoreKeysOf(shorter).map((key) => key.replace(/-$/, ''))
    expect(withoutDash.every((key) => !key.endsWith('-'))).toBe(true)
    expect(lookup([{ key: saved, createdAt: 1 }], 'unused', withoutDash)).toBe(saved)
  })

  test('a different platform restores nothing', () => {
    const saved = primaryOf(baseContext)
    for (const other of [{ os: 'macOS' }, { arch: 'ARM64' }]) {
      const context = { ...baseContext, ...other, runId: '1002' }
      expect(
        lookup([{ key: saved, createdAt: 1 }], primaryOf(context), restoreKeysOf(context))
      ).toBe(null)
    }
  })

  test('manifest-driven installs and the cache digest share the same toolchain inputs', () => {
    expect(workflow).toContain('bun-version-file: package.json')
    expect(workflow).toContain('node-version-file: package.json')
    const vitePlus = (rootPackage.devDependencies ?? rootPackage.dependencies ?? {})['vite-plus']
    expect(vitePlus).toMatch(/^\d+\.\d+\.\d+$/)
    expect(stepKey(RESTORE_STEP)).toContain("'package.json'")
    expect(stepKey(RESTORE_STEP)).toContain("'.mise.toml'")
    expect(stepKey(RESTORE_STEP)).toContain(
      "'scripts/fixtures/retired-github-workflows/task-cache-qualification.yml'"
    )
    const saved = primaryOf({ ...baseContext, hash: 'previous-toolchain-digest' })
    const current = { ...baseContext, hash: 'current-toolchain-digest', runId: '1002' }
    expect(lookup([{ key: saved, createdAt: 1 }], primaryOf(current), restoreKeysOf(current))).toBe(
      null
    )
  })
})

/**
 * How the pinned Code Foundry setup action names its Vite+ namespace and restore keys, restated from
 * `.github/actions/setup/action.yml` at the pinned Code Foundry release commit `a8fcac90f8c96e1f294aecc7f3a2e874803b9c2b` (v1.54.0).
 * The validation readers use the shared Vite+ cache contract tested below.
 */
const FOUNDRY_READER = {
  pinnedRef: 'a8fcac90f8c96e1f294aecc7f3a2e874803b9c2b',
  clean: (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_'),
  namespace(os: string, arch: string, node: string, bun: string, vitePlus: string): string {
    return ['vite-plus-v1', os, arch, `node${node}`, `bun${bun}`, `vp${vitePlus}`]
      .map(FOUNDRY_READER.clean)
      .join('-')
  },
  restoreKeys(namespace: string, workflowName: string, job: string, lockHash: string): string[] {
    return [
      `${namespace}-${workflowName}-${job}-${lockHash}-`,
      `${namespace}-${workflowName}-${job}-`,
      `${namespace}-`,
    ]
  },
}

const publish = (context: Context) => render(stepKey(READERS_STEP), context)

describe('the entry the validation readers receive', () => {
  // The retired fixture and its reader were pinned together. Live package pins
  // are verified separately and must not rewrite the historical cache model.
  const node = 'v26.14.0'
  const bun = '1.4.5'
  const vitePlus = '1.8.0'
  const namespace = FOUNDRY_READER.namespace('Linux', 'X64', node, bun, vitePlus)

  test('the lane publishes its qualified bytes inside the reader namespace', () => {
    expect(publish(baseContext).startsWith(`${namespace}-`)).toBe(true)
  })

  test('a reader reaches it only through the namespace fallback, and that fallback crosses a lockfile change', () => {
    const published = publish({ ...baseContext, hash: 'a'.repeat(64) })
    const keys = FOUNDRY_READER.restoreKeys(namespace, 'Validation', 'test', 'b'.repeat(64))
    // The reader's own lockfile hash differs, so its first two restore keys (hash and workflow/job) miss…
    expect(keys[0]).not.toBe(published)
    expect(published.startsWith(keys[0]!)).toBe(false)
    expect(published.startsWith(keys[1]!)).toBe(false)
    // …and only the last one, the bare namespace, reaches the qualified entry.
    expect(published.startsWith(keys[2]!)).toBe(true)
    expect(lookup([{ key: published, createdAt: 1 }], 'unused', keys)).toBe(published)
  })

  test('a reader of another platform or toolchain reaches nothing', () => {
    const published = publish(baseContext)
    const others = [
      FOUNDRY_READER.namespace('macOS', 'X64', node, bun, vitePlus),
      FOUNDRY_READER.namespace('Linux', 'ARM64', node, bun, vitePlus),
      FOUNDRY_READER.namespace('Linux', 'X64', 'v22.22.0', bun, vitePlus),
      FOUNDRY_READER.namespace('Linux', 'X64', node, `${bun}-incompatible`, vitePlus),
      FOUNDRY_READER.namespace('Linux', 'X64', node, bun, `${vitePlus}-incompatible`),
    ]
    for (const other of others) {
      const keys = FOUNDRY_READER.restoreKeys(other, 'Validation', 'test', baseContext.hash)
      expect(lookup([{ key: published, createdAt: 1 }], 'unused', keys)).toBe(null)
    }
  })

  test('the model is trusted only for the Code Foundry tag the repository pins', () => {
    const pinned = /^runtime_ref:\s*(\S+)/m.exec(foundryConfig)?.[1]
    expect(pinned).toBe(FOUNDRY_READER.pinnedRef)
  })
})

import { afterAll, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileAtomicSync, writeFileAtomicSync } from '../shell/src/atomic-file'
import { createCommandSurface, localContentSearchLimit } from '../shell/src/commands'
import { readStateFile } from '../shell/src/state-file'
import { forgetRipgrepProbe, probeRipgrep } from '../shell/src/dev-runtime/files/register'

const roots: string[] = []
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-shell-state-'))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

test('atomic writes replace whole files and leave no temporary behind', () => {
  const root = scratch()
  const path = join(root, 'state.json')
  writeFileAtomicSync(path, '{"a":1}')
  writeFileAtomicSync(path, '{"a":2}')
  expect(readFileSync(path, 'utf8')).toBe('{"a":2}')
  expect(readdirSync(root)).toEqual(['state.json'])
})

test('atomic create refuses an existing file and keeps it', () => {
  const root = scratch()
  const path = join(root, 'item.sealed')
  createFileAtomicSync(path, 'first')
  expect(() => createFileAtomicSync(path, 'second')).toThrow()
  expect(readFileSync(path, 'utf8')).toBe('first')
  expect(readdirSync(root)).toEqual(['item.sealed'])
})

test('a malformed state file is logged and moved aside, never silently dropped', () => {
  const root = scratch()
  const path = join(root, 'index.json')
  writeFileSync(path, '{"truncated":')
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(readStateFile(path, {})).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('truncated')
  } finally {
    warn.mockRestore()
  }
  expect(existsSync(path)).toBe(false)
  const [aside] = readdirSync(root)
  expect(aside).toMatch(/^index\.json\.corrupt-\d+$/)
  expect(readFileSync(join(root, aside!), 'utf8')).toBe('{"truncated":')
  // Absent is the ordinary first-run state: no log.
  expect(readStateFile(join(root, 'absent.json'), null)).toBeNull()
})

test('local-content search honours the requested page and caps an absent one', async () => {
  expect(localContentSearchLimit(undefined)).toBe(100)
  expect(localContentSearchLimit(20)).toBe(20)
  expect(localContentSearchLimit(0)).toBe(100)
  expect(localContentSearchLimit(10_000)).toBe(100)

  const invoke = createCommandSurface(scratch(), { authorizedWorkspaceId: () => 'workspace-a' })
  for (const digit of ['a', 'b', 'c']) {
    expect(
      await invoke('local_content_create', {
        input: {
          contentId: digit.repeat(32),
          workspaceId: 'workspace-a',
          plaintext: `note ${digit}`,
          contentType: 'task_objective',
          sensitivity: 'restricted',
          storagePolicy: 'local_authority',
          synchronizationPolicy: 'local_only',
        },
      })
    ).toMatchObject({ ok: true })
  }
  const page = await invoke('local_content_search', {
    input: { workspaceId: 'workspace-a', query: 'note', limit: 2 },
  })
  expect(page).toMatchObject({ ok: true })
  expect((page as { value: unknown[] }).value).toHaveLength(2)
  const all = await invoke('local_content_search', {
    input: { workspaceId: 'workspace-a', query: 'NOTE' },
  })
  expect((all as { value: unknown[] }).value).toHaveLength(3)
})

test.skipIf(process.platform === 'win32')(
  'ripgrep is probed once per binary, and a missing one is re-checked later',
  async () => {
    const root = scratch()
    const counter = join(root, 'count')
    const rg = join(root, 'rg')
    writeFileSync(rg, `#!/bin/sh\necho x >> '${counter}'\nexit 0\n`)
    chmodSync(rg, 0o755)
    const calls = () =>
      existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').length - 1 : 0

    expect(await probeRipgrep(rg)).toBe(true)
    expect(await probeRipgrep(rg)).toBe(true)
    expect(calls()).toBe(1)
    forgetRipgrepProbe(rg)
    expect(await probeRipgrep(rg)).toBe(true)
    expect(calls()).toBe(2)

    const missing = join(root, 'missing-rg')
    const start = Date.now()
    expect(await probeRipgrep(missing, start)).toBe(false)
    writeFileSync(missing, '#!/bin/sh\nexit 0\n')
    chmodSync(missing, 0o755)
    // Inside the recheck interval the miss is remembered; after it, the install is seen.
    expect(await probeRipgrep(missing, start + 1_000)).toBe(false)
    expect(await probeRipgrep(missing, start + 31_000)).toBe(true)
  }
)

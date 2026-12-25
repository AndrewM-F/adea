import { afterAll, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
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
import { whileUnreadable } from './fs-faults'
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

// A file size limit makes the system take part of a write and refuse the rest, like a full disk.
test.skipIf(process.platform === 'win32')(
  'a disk that takes only part of a write never leaves a cut-off file',
  () => {
    const root = scratch()
    writeFileAtomicSync(join(root, 'state.json'), 'the saved state')
    const script = `
      import { createFileAtomicSync, writeFileAtomicSync } from ${JSON.stringify(join(import.meta.dir, '../shell/src/atomic-file.ts'))}
      const [root] = process.argv.slice(-1)
      const outcome = []
      for (const write of [
        () => writeFileAtomicSync(root + '/state.json', 'x'.repeat(100_000)),
        () => createFileAtomicSync(root + '/new.json', 'x'.repeat(100_000)),
      ]) {
        try {
          write()
          outcome.push('saved')
        } catch (error) {
          outcome.push(error.code)
        }
      }
      console.log(JSON.stringify(outcome))`
    const child = Bun.spawnSync({
      cmd: [
        'sh',
        '-c',
        `trap '' XFSZ; ulimit -f 16; exec "$0" -e "$1" "$2"`,
        process.execPath,
        script,
        root,
      ],
      stderr: 'inherit',
    })
    expect(JSON.parse(child.stdout.toString())).toEqual(['EFBIG', 'EFBIG'])
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe('the saved state')
    expect(readdirSync(root)).toEqual(['state.json'])
  }
)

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

test('local content is not dropped while its index cannot be read, and a failed create can be retried', async () => {
  const root = scratch()
  const invoke = createCommandSurface(root, { authorizedWorkspaceId: () => 'workspace-a' })
  const create = (contentId: string) =>
    invoke('local_content_create', {
      input: { contentId, workspaceId: 'workspace-a', plaintext: `note ${contentId[0]}` },
    })
  const read = (contentId: string) =>
    invoke('local_content_read', { input: { contentId, workspaceId: 'workspace-a' } })
  const [first, second] = ['a'.repeat(32), 'b'.repeat(32)]
  const index = join(root, 'local-content', 'index.json')
  expect(await create(first)).toMatchObject({ ok: true })
  await whileUnreadable(index, async () => {
    expect(await create(second)).toMatchObject({ ok: false })
    expect(await read(first)).toMatchObject({ ok: false })
  })
  expect(await read(first)).toMatchObject({ value: { plaintext: 'note a' } })

  const rename = fs.renameSync
  const full = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === index) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    rename(from, to)
  })
  try {
    expect(await create(second)).toMatchObject({ ok: false })
  } finally {
    full.mockRestore()
  }
  expect(await create(second)).toMatchObject({ ok: true })
  expect(await read(second)).toMatchObject({ value: { plaintext: 'note b' } })
})

test('an update that finds no room keeps the old text under the old revision', async () => {
  const root = scratch()
  const invoke = createCommandSurface(root, { authorizedWorkspaceId: () => 'workspace-a' })
  const input = { contentId: 'a'.repeat(32), workspaceId: 'workspace-a' }
  const update = () =>
    invoke('local_content_update', { input: { ...input, expectedRevision: 1, plaintext: 'new' } })
  await invoke('local_content_create', { input: { ...input, plaintext: 'old' } })
  // Whichever of its writes the disk refuses.
  const write = fs.writeSync
  for (const refused of [1, 2]) {
    let writes = 0
    const full = spyOn(fs, 'writeSync').mockImplementation(((...args: unknown[]) => {
      writes += 1
      if (writes >= refused) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      return Reflect.apply(write, fs, args)
    }) as typeof fs.writeSync)
    try {
      expect(await update()).toMatchObject({ ok: false })
    } finally {
      full.mockRestore()
    }
    expect(await invoke('local_content_read', { input })).toMatchObject({
      value: { contentRef: { revision: 1 }, plaintext: 'old' },
    })
  }
  expect(readdirSync(join(root, 'local-content')).some((name) => name.includes('tmp'))).toBe(false)
  expect(await update()).toMatchObject({ ok: true, value: { revision: 2 } })
  expect(await invoke('local_content_read', { input })).toMatchObject({
    value: { contentRef: { revision: 2 }, plaintext: 'new' },
  })
})

test('a start removes only old temporary files of its own saves', () => {
  const root = scratch()
  const uuid = '0f8b7a52-1111-4222-8333-444455556666'
  const old = new Date(Date.now() - 2 * 60 * 60_000)
  const put = (folder: string, name: string, at?: Date) => {
    const path = join(root, folder, name)
    fs.mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(path, 'x')
    if (at) fs.utimesSync(path, at, at)
    return path
  }
  const dead = [
    put('local-content', `.adea-tmp-${uuid}`, old),
    put('local-content', `index.json.tmp-${uuid}`, old),
    put('desktop-state', 'device-sync.json.0123456789ab.tmp', old),
    put('desktop-state', 'device-sync.json.4242.tmp', old),
    put('desktop-state', `.preferences.json.4242.${'a'.repeat(32)}.tmp`, old),
    put('desktop-state/sounds', 'chime.wav.0123456789ab.tmp', old),
    put('desktop-state/sounds', `incoming-${uuid}.mp3`, old),
    put('provider-profiles', `.adea-tmp-${uuid}`, old),
  ]
  const kept = [
    // Another process may be saving this one now.
    put('desktop-state', `.adea-tmp-${uuid}`),
    put('desktop-state', 'device.key.0123456789ab.tmp', old),
    put('desktop-state', 'device-sync.json.corrupt-1', old),
    put('desktop-state', 'window-capture.json', old),
    put('desktop-state/sounds', 'custom.mp3', old),
    put('local-content', `${'d'.repeat(32)}.sealed`, old),
    put('local-content', 'notes.tmp', old),
    put('elsewhere', `.adea-tmp-${uuid}`, old),
  ]
  createCommandSurface(root)
  expect(dead.filter((path) => existsSync(path))).toEqual([])
  expect(kept.filter((path) => !existsSync(path))).toEqual([])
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

test('a delete of local content stopped at its index can be repeated and leaves no sealed file', async () => {
  const root = scratch()
  const invoke = createCommandSurface(root, { authorizedWorkspaceId: () => 'workspace-a' })
  const contentId = 'c'.repeat(32)
  const input = { contentId, workspaceId: 'workspace-a', expectedRevision: 1, plaintext: 'note' }
  await invoke('local_content_create', { input })
  const index = join(root, 'local-content', 'index.json')
  // Killed at the step after the first of the two: nothing later runs.
  const [rename, remove] = [fs.renameSync, fs.rmSync]
  let steps = 0
  const step = (run: () => void) => {
    steps += 1
    if (steps > 1) throw new Error('killed')
    run()
  }
  const spies = [
    spyOn(fs, 'renameSync').mockImplementation((from, to) =>
      to === index ? step(() => rename(from, to)) : rename(from, to)
    ),
    spyOn(fs, 'rmSync').mockImplementation((path, options) => step(() => remove(path, options))),
  ]
  try {
    expect(await invoke('local_content_delete', { input })).toMatchObject({ ok: false })
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  expect(await invoke('local_content_delete', { input })).toMatchObject({ ok: true })
  expect(readdirSync(join(root, 'local-content')).some((name) => name.endsWith('.sealed'))).toBe(
    false
  )
})

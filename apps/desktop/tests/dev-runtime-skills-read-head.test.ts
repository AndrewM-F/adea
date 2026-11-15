import { afterEach, expect, test, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { readSkillHead } from '../shell/src/dev-runtime/skills/read-head'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})
async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), 'skill-head-'))
  roots.push(root)
  return root
}

test('reads only the bounded prefix of a large file and closes the handle', async () => {
  const root = await fixture()
  const path = join(root, 'SKILL.md')
  await fs.writeFile(path, 'x'.repeat(8192) + 'not part of the head')
  await fs.truncate(path, 64 * 1024 * 1024)
  const handle = await fs.open(path, 'r')
  const read = spyOn(handle, 'read')
  const close = spyOn(handle, 'close')
  const open = spyOn(fs, 'open').mockResolvedValue(handle)
  try {
    expect(await readSkillHead(path)).toBe('x'.repeat(8192))
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0]![0]!.buffer!.byteLength).toBe(8192)
    expect(read.mock.calls[0]![0]!.length).toBe(8192)
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    open.mockRestore()
    read.mockRestore()
    close.mockRestore()
  }
})

test('preserves short, empty and symlinked regular files; skips missing files and directories', async () => {
  const root = await fixture()
  const file = join(root, 'regular')
  const link = join(root, 'SKILL.md')
  await fs.writeFile(file, '---\nname: linked\n---')
  await fs.symlink(file, link)
  expect(await readSkillHead(link)).toBe('---\nname: linked\n---')
  await fs.writeFile(file, '')
  expect(await readSkillHead(link)).toBe('')
  expect(await readSkillHead(root)).toBeUndefined()
  expect(await readSkillHead(join(root, 'missing'))).toBeUndefined()
})

test.skipIf(process.platform === 'win32')(
  'rejects a FIFO without opening it or waiting for a writer',
  async () => {
    const path = join(await fixture(), 'SKILL.md')
    expect(spawnSync('mkfifo', [path]).status).toBe(0)
    const open = spyOn(fs, 'open')
    try {
      expect(await readSkillHead(path)).toBeUndefined()
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  }
)

test('rechecks the opened descriptor and closes it if the path changed to a nonregular file', async () => {
  const root = await fixture()
  const path = join(root, 'SKILL.md')
  await fs.writeFile(path, 'regular before open')
  const handle = await fs.open(root, 'r')
  const close = spyOn(handle, 'close')
  const read = spyOn(handle, 'read')
  const open = spyOn(fs, 'open').mockResolvedValue(handle)
  try {
    expect(await readSkillHead(path)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    open.mockRestore()
    read.mockRestore()
    close.mockRestore()
  }
})

import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrationCountThrough } from '../../src/migration-journal'

async function folderWith(tags: readonly string[]) {
  const folder = await mkdtemp(join(tmpdir(), 'migration-target-'))
  await mkdir(join(folder, 'meta'))
  await writeFile(
    join(folder, 'meta/_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: tags.map((tag, idx) => ({
        idx,
        version: '7',
        when: 1000 + idx,
        tag,
        breakpoints: true,
      })),
    })
  )
  return folder
}

test('a journal tag selects the migrations up to and including it', async () => {
  const folder = await folderWith(['0000_a', '0001_b', '0002_c'])
  try {
    expect(migrationCountThrough(folder, '0000_a')).toBe(1)
    expect(migrationCountThrough(folder, '0001_b')).toBe(2)
    expect(migrationCountThrough(folder, '0002_c')).toBe(3)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('anything that is not exactly a journal tag is refused', async () => {
  const folder = await folderWith(['0000_a', '0001_b'])
  try {
    for (const target of ['0001', '0001_', '0001_B', '0001_b ', '0002_c', '', 'latest'])
      expect(() => migrationCountThrough(folder, target)).toThrow('not a tag')
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

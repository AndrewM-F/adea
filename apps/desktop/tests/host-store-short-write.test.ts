// A disk that fills up while a file is written takes part of the bytes: the write call reports a
// short count instead of failing. The save must refuse and leave the stored file as it was, never put
// the cut-off copy in its place. The file size limit of a child process fills up the same way.
// (Project files saved from the editor: dev-runtime-files-full-disk.test.ts; synced ones: folder-sync-full-disk.test.ts.)
import { afterEach, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDurableJsonStore } from '../shell/src/dev-runtime/host-store'

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function temporaryFolder(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'adea-short-write-')))
  folders.push(folder)
  return folder
}

const open = (file: string) =>
  createDurableJsonStore<{ text: string }>({ file, schemaVersion: 1, label: 'test' })

/** Runs `code` in a process that may write 8 blocks to a file at most; what it printed. */
function withFullDisk(code: string): string {
  const child = Bun.spawnSync(
    ['/bin/sh', '-c', 'ulimit -f 8 && exec "$0" -e "$1"', process.execPath, code],
    { cwd: import.meta.dir, env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } }
  )
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return child.stdout.toString().trim()
}

const attempt = (statement: string) =>
  `try { ${statement}; console.log('saved') } catch (error) { console.log(error.code) }`

test.skipIf(process.platform === 'win32')(
  'a save cut short by a full disk is refused and the stored records stay',
  () => {
    const folder = temporaryFolder()
    const store = join(folder, 'store.json')
    const owned = join(folder, 'owned.json')
    open(store).save([{ text: 'kept' }])
    writeFileSync(owned, 'kept')

    expect(
      withFullDisk(`
        const { createDurableJsonStore, writeOwnerOnlyAtomic } = await import('../shell/src/dev-runtime/host-store')
        const large = 'x'.repeat(100_000)
        const store = createDurableJsonStore({ file: ${JSON.stringify(store)}, schemaVersion: 1, label: 'test' })
        ${attempt('store.save([{ text: large }])')}
        ${attempt(`writeOwnerOnlyAtomic(${JSON.stringify(owned)}, large)`)}
      `).split('\n')
    ).toEqual(['EFBIG', 'EFBIG'])

    expect(open(store).load().records).toEqual([{ text: 'kept' }])
    expect(readFileSync(owned, 'utf8')).toBe('kept')
    // No half-written copy is left beside them either.
    expect(readdirSync(folder).toSorted()).toEqual(['owned.json', 'store.json'])
  }
)

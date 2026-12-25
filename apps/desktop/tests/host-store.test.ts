import { describe, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDurableJsonStore,
  createDurableSqliteStore,
  writeOwnerOnlyAtomic,
} from '../shell/src/dev-runtime/host-store'

describe('durable host store permissions', () => {
  test('tightens an existing store before reading it', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-'))
    try {
      const directory = join(root, 'state')
      const file = join(directory, 'records.json')
      mkdirSync(directory, { recursive: true, mode: 0o755 })
      writeFileSync(
        file,
        JSON.stringify({ schemaVersion: 1, savedAt: '', records: [{ value: 'ok' }] }),
        { mode: 0o644 }
      )

      const store = createDurableJsonStore<{ value: string }>({
        file,
        schemaVersion: 1,
        label: 'test',
      })
      expect(store.load().records).toEqual([{ value: 'ok' }])
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// A write to a disk that is almost full stores what fits and reports no error. The process file
// size limit does the same. Windows has no such limit to test with.
test.skipIf(process.platform === 'win32')(
  'a file the disk has no room for keeps its old content and leaves nothing behind',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-full-'))
    const shell = join(import.meta.dir, '../shell/src')
    try {
      const script = join(root, 'save.ts')
      writeFileSync(
        script,
        `import { createDurableJsonStore, writeOwnerOnlyAtomic } from '${shell}/dev-runtime/host-store'
import { writeFileAtomicSync } from '${shell}/atomic-file'
const [root, size] = [process.argv[2]!, Number(process.argv[3])]
const text = 'x'.repeat(size)
const refused: boolean[] = []
const attempt = (run: () => unknown) => {
  try { run(); refused.push(false) } catch { refused.push(true) }
}
attempt(() =>
  createDurableJsonStore({ file: root + '/state/store.json', schemaVersion: 1, label: 'test' }).save([text]))
attempt(() => writeOwnerOnlyAtomic(root + '/state/owner', text))
attempt(() => writeFileAtomicSync(root + '/state/atomic', text))
console.log(JSON.stringify(refused))
`
      )
      const save = (size: number) => {
        const run = Bun.spawnSync(
          [
            '/bin/sh',
            '-c',
            'ulimit -f 200; exec "$@"',
            'sh',
            process.execPath,
            script,
            root,
            `${size}`,
          ],
          { env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } }
        )
        return JSON.parse(run.stdout.toString()) as boolean[]
      }
      expect(save(10)).toEqual([false, false, false])
      const files = readdirSync(join(root, 'state')).toSorted()
      expect(save(400_000)).toEqual([true, true, true])
      expect(readdirSync(join(root, 'state')).toSorted()).toEqual(files)
      for (const name of ['store.json', 'owner', 'atomic'])
        expect(readFileSync(join(root, 'state', name), 'utf8')).toContain('x'.repeat(10))
      expect(
        createDurableJsonStore<string>({
          file: join(root, 'state', 'store.json'),
          schemaVersion: 1,
          label: 'test',
        }).load().records
      ).toEqual(['x'.repeat(10)])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test.skipIf(process.platform === 'win32')(
  'a change the disk refuses leaves the database as it was, with no copies beside it',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-full-'))
    try {
      const script = join(root, 'commit.ts')
      writeFileSync(
        script,
        `import { createDurableSqliteStore } from '${join(import.meta.dir, '../shell/src')}/dev-runtime/host-store'
const store = createDurableSqliteStore({ file: process.argv[2]!, schemaVersion: 1, label: 'test' })
store.load()
store.save([{ value: 'kept' }])
const codes: string[] = []
for (let index = 0; index < 3; index += 1) {
  try { store.commit({ upserts: [{ id: 'large', value: 'x'.repeat(400_000) }] }); codes.push('ok') }
  catch (error) { codes.push((error as { code: string }).code) }
}
console.log(JSON.stringify(codes))
`
      )
      const file = join(root, 'state', 'records.sqlite3')
      const run = Bun.spawnSync([
        '/bin/sh',
        '-c',
        'ulimit -f 200; exec "$@"',
        'sh',
        process.execPath,
        script,
        file,
      ])
      expect(JSON.parse(run.stdout.toString())).toEqual(Array(3).fill('unavailable'))
      expect(readdirSync(join(root, 'state')).filter((name) => name.includes('corrupt'))).toEqual(
        []
      )
      expect(
        createDurableSqliteStore({ file, schemaVersion: 1, label: 'test' }).load().records
      ).toEqual([{ value: 'kept' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

const scope = {
  accountId: 'account-a',
  workspaceId: 'workspace-a',
  runtimeNodeId: 'node-a',
} as const

function sqliteStore(root: string, overrides: Record<string, unknown> = {}) {
  return createDurableSqliteStore<{ value: string }>({
    file: join(root, 'state', 'records.sqlite3'),
    schemaVersion: 1,
    label: 'test sqlite',
    scope,
    ...overrides,
  })
}

describe('memoised durable JSON store', () => {
  function storeAt(file: string, memoizeParsed: boolean) {
    return createDurableJsonStore<{ value: string }>({
      file,
      schemaVersion: 1,
      label: 'memo test',
      memoizeParsed,
    })
  }

  test('a save is seen by the very next read, even when the file size is unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-memo-'))
    try {
      const file = join(root, 'state', 'records.json')
      const store = storeAt(file, true)
      store.save([{ value: 'aa' }])
      expect(store.load().records).toEqual([{ value: 'aa' }])
      // Same byte length as before, written right away: the memo must not hold the old parse.
      store.save([{ value: 'bb' }])
      expect(store.load().records).toEqual([{ value: 'bb' }])
      store.save([])
      expect(store.load().records).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an unchanged file is parsed once, and another instance sees a save at once', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-memo-'))
    try {
      const file = join(root, 'state', 'records.json')
      const writer = storeAt(file, true)
      const reader = storeAt(file, true)
      writer.save([{ value: 'one' }])
      const first = reader.load()
      expect(reader.load()).toBe(first)
      writer.save([{ value: 'two' }])
      expect(reader.load().records).toEqual([{ value: 'two' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an external rewrite that changes the file is seen by the next read', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-memo-'))
    try {
      const file = join(root, 'state', 'records.json')
      const store = storeAt(file, true)
      store.save([{ value: 'first' }])
      expect(store.load().records).toEqual([{ value: 'first' }])
      // A larger rewrite is also detected without going through the store.
      writeFileSync(
        file,
        JSON.stringify({ schemaVersion: 1, savedAt: '', records: [{ value: 'second and longer' }] })
      )
      expect(store.load().records).toEqual([{ value: 'second and longer' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('reads a same-size external write even when its modification time is unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-memo-'))
    try {
      const file = join(root, 'state', 'records.json')
      const store = storeAt(file, true)
      const at = new Date('2026-01-01T00:00:00Z')
      const put = (value: string) => {
        writeFileSync(file, JSON.stringify({ schemaVersion: 1, savedAt: '', records: [{ value }] }))
        utimesSync(file, at, at)
      }
      store.save([])
      put('aa')
      const before = statSync(file, { bigint: true })
      expect(store.load().records).toEqual([{ value: 'aa' }])
      put('bb')
      const after = statSync(file, { bigint: true })
      expect([after.ino, after.size, after.mtimeNs]).toEqual([
        before.ino,
        before.size,
        before.mtimeNs,
      ])
      expect(store.load().records).toEqual([{ value: 'bb' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a store that does not opt in re-reads the file on every load', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-memo-'))
    try {
      const file = join(root, 'state', 'records.json')
      const store = storeAt(file, false)
      store.save([{ value: 'x' }])
      expect(store.load()).not.toBe(store.load())
      expect(store.load().records).toEqual([{ value: 'x' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('a durable store that cannot be written or read', () => {
  const stateDir = (root: string) => join(root, 'state')
  const jsonStore = (root: string, schemaVersion = 1) =>
    createDurableJsonStore<{ value: string }>({
      file: join(stateDir(root), 'records.json'),
      schemaVersion,
      label: 'json test',
    })

  // A file size limit makes the system take part of a write and refuse the rest, like a full disk.
  test.skipIf(process.platform === 'win32')(
    'a disk that takes only part of a save keeps the saved records',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'adea-host-store-full-'))
      try {
        jsonStore(root).save([{ value: 'saved' }])
        writeOwnerOnlyAtomic(join(stateDir(root), 'ledger.json'), 'saved ledger')
        sqliteStore(root).save([{ value: 'saved' }])
        const files = readdirSync(stateDir(root)).toSorted()
        const script = `
        import { createDurableJsonStore, createDurableSqliteStore, writeOwnerOnlyAtomic } from ${JSON.stringify(join(import.meta.dir, '../shell/src/dev-runtime/host-store.ts'))}
        const [dir] = process.argv.slice(-1)
        const big = 'x'.repeat(100_000)
        const outcome = []
        for (const write of [
          () => createDurableJsonStore({ file: dir + '/records.json', schemaVersion: 1, label: 'json test' }).save([{ value: big }]),
          () => writeOwnerOnlyAtomic(dir + '/ledger.json', big),
          () => createDurableSqliteStore({ file: dir + '/records.sqlite3', schemaVersion: 1, label: 'test sqlite', scope: ${JSON.stringify(scope)} }).save([{ value: big }]),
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
            `trap '' XFSZ; ulimit -f 80; exec "$0" -e "$1" "$2"`,
            process.execPath,
            script,
            stateDir(root),
          ],
          stderr: 'inherit',
        })
        expect(JSON.parse(child.stdout.toString())).toEqual(['EFBIG', 'EFBIG', 'unavailable'])
        expect(jsonStore(root).load().records).toEqual([{ value: 'saved' }])
        expect(readFileSync(join(stateDir(root), 'ledger.json'), 'utf8')).toBe('saved ledger')
        expect(sqliteStore(root).load().records).toEqual([{ value: 'saved' }])
        // No half-written temporary, and no recovery copy of a database that is not damaged.
        expect(
          readdirSync(stateDir(root))
            .filter((name) => !/-(?:wal|shm)$/.test(name))
            .toSorted()
        ).toEqual(files)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  test('a store a newer version wrote stays in place and is never written over', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-newer-'))
    try {
      jsonStore(root, 2).save([{ value: 'from the newer app' }])
      const older = jsonStore(root)
      const code = (run: () => unknown) => {
        try {
          run()
        } catch (error) {
          return (error as { code?: string }).code
        }
      }
      expect(code(() => older.load())).toBe('unsupported_version')
      expect(code(() => older.load())).toBe('unsupported_version')
      // A caller that gave up on the read and saves what it has is refused too.
      expect(code(() => older.save([{ value: 'older' }]))).toBe('unsupported_version')
      expect(readdirSync(stateDir(root))).toEqual(['records.json'])
      expect(jsonStore(root, 2).load().records).toEqual([{ value: 'from the newer app' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a store read at start loads a newer version as empty, and never loses it', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-start-'))
    try {
      const file = join(stateDir(root), 'records.json')
      const open = (onNewer: 'empty' | 'replace') =>
        createDurableJsonStore<{ value: string }>({
          file,
          schemaVersion: 1,
          label: 'test',
          onNewer,
        })
      jsonStore(root, 2).save([{ value: 'from the newer app' }])
      const newer = readFileSync(file, 'utf8')
      expect(open('empty').load().records).toEqual([])
      expect(() => open('empty').save([{ value: 'older' }])).toThrow(/newer version of Adea/)
      expect(readFileSync(file, 'utf8')).toBe(newer)

      expect(open('replace').load().records).toEqual([])
      open('replace').save([{ value: 'older' }])
      expect(open('replace').load().records).toEqual([{ value: 'older' }])
      const kept = readdirSync(stateDir(root)).filter((name) => name.includes('.newer-'))
      expect(kept.map((name) => readFileSync(join(stateDir(root), name), 'utf8'))).toEqual([newer])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a damaged store that cannot be moved aside is copied before it is replaced', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-held-'))
    const store = jsonStore(root)
    store.save([{ value: 'saved' }])
    const damaged = '{"schemaVersion":1,"records":[{"value":"precious'
    writeFileSync(join(stateDir(root), 'records.json'), damaged)
    // Windows refuses to rename a file another program (a virus scanner) has open.
    const rename = fs.renameSync
    const held = spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      if (to.includes('.corrupt-')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      rename(from, to)
    }) as never)
    try {
      expect(() => store.load()).toThrow()
      expect(() => store.load()).toThrow()
      store.save([{ value: 'new' }])
      const kept = readdirSync(stateDir(root)).filter((name) => name.includes('.corrupt-'))
      expect(kept.map((name) => readFileSync(join(stateDir(root), name), 'utf8'))).toEqual([
        damaged,
      ])
      expect(store.load().records).toEqual([{ value: 'new' }])
    } finally {
      held.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a damaged store keeps its exact bytes aside', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-damaged-'))
    try {
      const damaged = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0x80])
      jsonStore(root).save([])
      writeFileSync(join(stateDir(root), 'records.json'), damaged)
      expect(() => jsonStore(root).load()).toThrow('corrupt_state')
      const [kept, ...rest] = readdirSync(stateDir(root))
      expect(rest).toEqual([])
      expect(kept).toStartWith('records.json.corrupt-')
      expect(readFileSync(join(stateDir(root), kept!)).equals(damaged)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a database another process holds is not called damaged', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-busy-'))
    try {
      sqliteStore(root).save([{ value: 'first' }])
      const other = new Database(join(stateDir(root), 'records.sqlite3'))
      other.exec('BEGIN IMMEDIATE')
      expect(() => sqliteStore(root).save([{ value: 'second' }])).toThrow('SQLITE_BUSY')
      other.exec('ROLLBACK')
      other.close()
      expect(readdirSync(stateDir(root)).some((name) => name.includes('.corrupt-'))).toBe(false)
      sqliteStore(root).save([{ value: 'second' }])
      expect(sqliteStore(root).load().records).toEqual([{ value: 'second' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a damaged database read again and again keeps one copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-host-store-copies-'))
    try {
      sqliteStore(root).save([{ value: 'x' }])
      writeFileSync(join(stateDir(root), 'records.sqlite3'), 'not a database'.repeat(100))
      for (let index = 0; index < 3; index += 1)
        expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      expect(readdirSync(stateDir(root)).filter((name) => name.includes('.corrupt-'))).toHaveLength(
        1
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('durable SQLite host store', () => {
  test('uses WAL/full-sync SQLite with owner-only files and survives restart', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const store = sqliteStore(root)
      store.save([{ value: 'persisted' }])
      expect(store.load().records).toEqual([{ value: 'persisted' }])

      const db = new Database(file)
      expect(db.query('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
      db.close()

      const restarted = sqliteStore(root)
      expect(restarted.load().records).toEqual([{ value: 'persisted' }])
      expect(statSync(join(root, 'state')).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('migrates one legacy envelope transactionally and retains the source', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const legacyFile = join(root, 'state', 'records.json')
      mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
      writeFileSync(
        legacyFile,
        JSON.stringify({ schemaVersion: 1, savedAt: 'legacy', records: [{ value: 'legacy' }] }),
        { mode: 0o600 }
      )
      const store = sqliteStore(root, { legacyFile })
      expect(store.load()).toEqual({
        schemaVersion: 1,
        savedAt: 'legacy',
        records: [{ value: 'legacy' }],
      })
      expect(statSync(legacyFile).mode & 0o777).toBe(0o600)
      expect(readdirSync(join(root, 'state'))).toContain('records.json')
      const database = new Database(join(root, 'state', 'records.sqlite3'), { readonly: true })
      expect(
        database.query('SELECT migration_state FROM durable_store_metadata WHERE id = 1').get()
      ).toMatchObject({ migration_state: 'migrated' })
      database.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects a symlinked legacy source before reading it', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const legacyFile = join(root, 'state', 'records.json')
      const targetFile = join(root, 'state', 'records-target.json')
      mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
      writeFileSync(
        targetFile,
        JSON.stringify({ schemaVersion: 1, savedAt: 'legacy', records: [{ value: 'unsafe' }] }),
        { mode: 0o644 }
      )
      symlinkSync(targetFile, legacyFile)

      expect(() => sqliteStore(root, { legacyFile }).load()).toThrow('corrupt_state')
      expect(statSync(targetFile).mode & 0o777).toBe(0o644)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('retries an interrupted migration from the untouched legacy source', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const legacyFile = join(root, 'state', 'records.json')
      mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
      writeFileSync(
        legacyFile,
        JSON.stringify({ schemaVersion: 1, savedAt: 'legacy', records: [{ value: 'retry' }] }),
        { mode: 0o600 }
      )
      const interrupted = sqliteStore(root, {
        legacyFile,
        onMigrationStage: (stage: string) => {
          if (stage === 'before_commit') throw new Error('simulated interruption')
        },
      })
      expect(() => interrupted.load()).toThrow('simulated interruption')

      const retried = sqliteStore(root, { legacyFile })
      expect(retried.load().records).toEqual([{ value: 'retry' }])
      expect(readdirSync(join(root, 'state'))).toContain('records.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails closed instead of reimporting stale JSON after SQLite data loss', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const legacyFile = join(root, 'state', 'records.json')
      mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
      writeFileSync(
        legacyFile,
        JSON.stringify({ schemaVersion: 1, savedAt: 'legacy', records: [{ value: 'A' }] }),
        { mode: 0o600 }
      )
      const store = sqliteStore(root, { legacyFile })
      expect(store.load().records).toEqual([{ value: 'A' }])
      store.save([{ value: 'B' }])

      rmSync(file, { force: true })
      rmSync(`${file}-wal`, { force: true })
      rmSync(`${file}-shm`, { force: true })

      expect(() => sqliteStore(root, { legacyFile }).load()).toThrow('corrupt_state')
      expect(readdirSync(join(root, 'state'))).toContain('records.sqlite3.migration.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails closed instead of returning empty records after native SQLite data loss', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const store = sqliteStore(root)
      store.save([{ value: 'B' }])
      expect(readdirSync(join(root, 'state'))).toContain('records.sqlite3.migration.json')
      rmSync(`${file}.migration.json`, { force: true })
      expect(store.load().records).toEqual([{ value: 'B' }])
      expect(readdirSync(join(root, 'state'))).toContain('records.sqlite3.migration.json')

      rmSync(file, { force: true })
      rmSync(`${file}-wal`, { force: true })
      rmSync(`${file}-shm`, { force: true })

      expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('retries a persisted pending migration only for the same SQLite identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const legacyFile = join(root, 'state', 'records.json')
      const ledgerFile = `${file}.migration.json`
      mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
      sqliteStore(root).load()
      const db = new Database(file)
      const databaseId = (
        db.query('SELECT database_id FROM durable_store_metadata WHERE id = 1').get() as {
          database_id: string
        }
      ).database_id
      db.close()
      const legacyBytes = Buffer.from(
        JSON.stringify({ schemaVersion: 1, savedAt: 'legacy', records: [{ value: 'retry' }] })
      )
      writeFileSync(legacyFile, legacyBytes, { mode: 0o600 })
      writeFileSync(
        ledgerFile,
        JSON.stringify({
          formatVersion: 1,
          schemaVersion: 1,
          scopeKey: JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]),
          databaseId,
          sourceDigest: createHash('sha256').update(legacyBytes).digest('hex'),
          origin: 'legacy',
          state: 'pending',
        }),
        { mode: 0o600 }
      )

      expect(sqliteStore(root, { legacyFile }).load().records).toEqual([{ value: 'retry' }])
      expect(JSON.parse(readFileSync(ledgerFile, 'utf8')) as { state: string }).toMatchObject({
        state: 'complete',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails closed and retains a corrupted SQLite payload', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const store = sqliteStore(root)
      store.save([{ value: 'safe' }])
      const db = new Database(file)
      db.query('UPDATE durable_store_records SET payload = ? WHERE id = 1').run('{bad')
      db.close()

      expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      expect(
        readdirSync(join(root, 'state')).some((name) => name.startsWith('records.sqlite3.corrupt-'))
      ).toBe(true)
      expect(statSync(file).isFile()).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a damaged ledger is kept aside when the database holds its own scope and records', () => {
    for (const damage of ['', '{"formatVersion":1,"sche', '\0'.repeat(200)]) {
      const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
      try {
        const ledgerFile = join(root, 'state', 'records.sqlite3.migration.json')
        sqliteStore(root).save([{ value: 'safe' }])
        const whole = readFileSync(ledgerFile, 'utf8')
        writeFileSync(ledgerFile, damage)

        expect(sqliteStore(root).load().records).toEqual([{ value: 'safe' }])
        expect(readFileSync(ledgerFile, 'utf8')).toBe(whole)
        const kept = readdirSync(join(root, 'state')).filter((name) => name.includes('.corrupt-'))
        expect(kept).toHaveLength(1)
        expect(readFileSync(join(root, 'state', kept[0]!), 'utf8')).toBe(damage)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  test('a damaged ledger stays refused when the database holds no records or the ledger names another', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const ledgerFile = `${file}.migration.json`
      sqliteStore(root).save([{ value: 'safe' }])
      const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8')) as object
      writeFileSync(ledgerFile, JSON.stringify({ ...ledger, databaseId: 'f'.repeat(36) }))
      expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      writeFileSync(ledgerFile, JSON.stringify({ ...ledger, scopeKey: 'another scope' }))
      expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      // The database is gone and only its damaged ledger says it was there.
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true })
      writeFileSync(ledgerFile, '{cut')
      expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      expect(readFileSync(ledgerFile, 'utf8')).toBe('{cut')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('keeps one copy of a damaged database however often it is opened', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      const copies = () =>
        readdirSync(join(root, 'state')).filter((name) => name.includes('.corrupt-'))
      sqliteStore(root).save([{ value: 'safe' }])
      const db = new Database(file)
      db.query('UPDATE durable_store_records SET payload = ? WHERE id = 1').run('{bad')
      db.close()
      for (let start = 0; start < 4; start += 1)
        expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      expect(copies()).toHaveLength(1)

      writeFileSync(file, readFileSync(file).fill(7, 0, 200))
      for (const name of copies()) rmSync(join(root, 'state', name))
      for (let start = 0; start < 4; start += 1)
        expect(() => sqliteStore(root).load()).toThrow('corrupt_state')
      expect(copies()).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects a foreign scope before returning records', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      sqliteStore(root).save([{ value: 'private' }])
      expect(() =>
        createDurableSqliteStore({
          file,
          schemaVersion: 1,
          label: 'foreign sqlite',
          scope: { ...scope, workspaceId: 'workspace-b' },
        }).load()
      ).toThrow('corrupt_state')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects an unsupported SQLite format version without replacing the file', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-sqlite-store-'))
    try {
      const file = join(root, 'state', 'records.sqlite3')
      sqliteStore(root).save([{ value: 'versioned' }])
      const db = new Database(file)
      db.exec('PRAGMA user_version = 99')
      db.close()

      expect(() => sqliteStore(root).load()).toThrow('unsupported_version')
      expect(statSync(file).isFile()).toBe(true)
      expect(
        readdirSync(join(root, 'state')).some((name) => name.startsWith('records.sqlite3.corrupt-'))
      ).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

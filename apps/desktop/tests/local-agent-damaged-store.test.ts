// A conversation store that cannot be opened never keeps the app from starting: a damaged one is kept
// beside a new one, and one that is only out of reach is left alone.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryKeychainPort } from '../shell/src/desktop-auth-store'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { goodCopyPath, keepGoodCopy } from '../shell/src/store-good-copy'
import { openDeviceAgentStore, openLocalAgentStore } from '../shell/src/local-agent/store'
import { standInEngine } from './support/engine-stand-in'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function storePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'local-agent-store-'))
  directories.push(directory)
  return join(directory, 'store.db')
}

const DAY = 24 * 60 * 60_000

describe('a store that cannot be opened', () => {
  for (const [damage, apply] of [
    ['garbage', (path: string) => writeFileSync(path, 'not a database at all')],
    [
      'a store cut in half',
      (path: string) => truncateSync(path, readFileSync(path).byteLength / 2),
    ],
  ] as const)
    test(`${damage} is kept beside a new store, with its journal`, () => {
      const path = storePath()
      openLocalAgentStore(path).close()
      apply(path)
      const damaged = readFileSync(path)
      writeFileSync(`${path}-wal`, 'last changes')
      const lines: string[] = []

      openDeviceAgentStore(path, (line) => lines.push(line)).close()

      const kept = readdirSync(join(path, '..')).filter((name) => name.includes('.corrupt-'))
      const store = kept.find((name) => !/-(wal|shm)$/.test(name))!
      expect(readFileSync(join(path, '..', store)).equals(damaged)).toBe(true)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(store)
      // The new store opens as any other from then on.
      openDeviceAgentStore(path, (line) => lines.push(line)).close()
      expect(lines).toHaveLength(1)
    })

  const names = (path: string) => {
    const db = new Database(path)
    try {
      return db.query('SELECT name FROM kept_probe').values().flat()
    } finally {
      db.close()
    }
  }
  const write = (path: string, name: string) => {
    openLocalAgentStore(path).close()
    const db = new Database(path)
    db.exec('CREATE TABLE IF NOT EXISTS kept_probe (name TEXT)')
    db.query('INSERT INTO kept_probe VALUES (?)').run(name)
    db.close()
  }

  for (const [damage, bytes] of [
    ['damaged', 'not a database at all'],
    ['emptied', ''],
  ] as const)
    test(`a ${damage} one is brought back from its last good copy`, async () => {
      const path = storePath()
      write(path, 'Octy')
      expect(await keepGoodCopy(path, DAY)).toBe(true)
      writeFileSync(path, bytes)
      const told: unknown[][] = []

      openDeviceAgentStore(path, undefined, (...args) => told.push(args)).close()

      expect(names(path)).toEqual(['Octy'])
      expect(told).toHaveLength(1)
      expect(readFileSync(told[0]![0] as string, 'utf8')).toBe(bytes)
      expect(Date.parse(told[0]![1] as string)).toBeGreaterThan(Date.now() - 60_000)
      expect(existsSync(goodCopyPath(path))).toBe(true)
    })

  test('a copy is made when the last is old enough, and never of a damaged store', async () => {
    const path = storePath()
    write(path, 'first')
    expect(await keepGoodCopy(path, DAY)).toBe(true)
    write(path, 'second')
    expect(await keepGoodCopy(path, DAY)).toBe(false)
    expect(await keepGoodCopy(path, DAY, Date.now() + DAY + 60_000)).toBe(true)
    expect(names(goodCopyPath(path))).toEqual(['first', 'second'])

    writeFileSync(path, 'not a database at all')
    await expect(keepGoodCopy(path, DAY, Date.now() + DAY + 60_000)).rejects.toThrow()
    expect(names(goodCopyPath(path))).toEqual(['first', 'second'])
    expect(readdirSync(join(path, '..')).some((name) => name.includes('.tmp-'))).toBe(false)
  })

  test('a damaged copy is passed over for a new store', () => {
    const path = storePath()
    writeFileSync(path, 'not a database at all')
    writeFileSync(goodCopyPath(path), 'nor is this')
    const told: unknown[][] = []
    openDeviceAgentStore(path, undefined, (...args) => told.push(args)).close()
    expect(told).toHaveLength(1)
    expect(told[0]![1]).toBeUndefined()
  })

  test('where a damaged one was kept is told once', () => {
    const local = (path: string) =>
      createDeviceLocalAgent({
        dataDir: join(path, '..'),
        storePath: path,
        credentialStore: createInMemoryVaultKeyStore(),
        host: () => undefined,
        roamTurns: standInEngine(),
      })
    expect(local(storePath()).takeKeptStore()).toBeUndefined()
    const path = storePath()
    writeFileSync(path, 'not a database at all')

    const damaged = local(path)
    const kept = damaged.takeKeptStore() as string
    expect(readFileSync(kept, 'utf8')).toBe('not a database at all')
    expect(damaged.takeKeptStore()).toBeUndefined()
    expect(local(path).takeKeptStore()).toBeUndefined()
  })

  test('one that is only locked or out of reach is not replaced', () => {
    const path = storePath()
    mkdirSync(path)
    expect(() => openDeviceAgentStore(path)).toThrow()
    expect(existsSync(path)).toBe(true)
    expect(readdirSync(join(path, '..'))).toEqual(['store.db'])
  })

  test('does not stop the app from starting', () => {
    const path = storePath()
    mkdirSync(path)
    const lines: string[] = []
    const local = createDeviceLocalAgent({
      dataDir: join(path, '..'),
      storePath: path,
      credentialStore: createInMemoryVaultKeyStore(),
      externalAgentSecrets: createMemoryKeychainPort(),
      externalAgentCloud: () => undefined,
      host: () => undefined,
      roamTurns: standInEngine(),
      log: (line) => lines.push(line),
    })
    expect(local.signedInExternalAgents).toBeUndefined()
    expect(lines.join()).toContain('linked agents could not start (SQLITE_CANTOPEN)')
  })
})

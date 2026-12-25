// A conversation store that cannot be opened never keeps the app from starting: a damaged one is kept
// beside a new one, and one that is only out of reach is left alone.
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
import { openDeviceAgentStore, openLocalAgentStore } from '../shell/src/local-agent/store'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function storePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'local-agent-store-'))
  directories.push(directory)
  return join(directory, 'store.db')
}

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

  test('where a damaged one was kept is told once', () => {
    const local = (path: string) =>
      createDeviceLocalAgent({
        dataDir: join(path, '..'),
        storePath: path,
        credentialStore: createInMemoryVaultKeyStore(),
        host: () => undefined,
      })
    expect(local(storePath()).takeKeptStore()).toBeUndefined()
    const path = storePath()
    writeFileSync(path, 'not a database at all')

    const damaged = local(path)
    const kept = damaged.takeKeptStore()!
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
      log: (line) => lines.push(line),
    })
    expect(local.signedInExternalAgents).toBeUndefined()
    expect(lines.join()).toContain('linked agents could not start (SQLITE_CANTOPEN)')
  })
})

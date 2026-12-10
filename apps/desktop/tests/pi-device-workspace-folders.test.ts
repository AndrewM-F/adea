import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DevScope } from '../shell/src/dev-runtime/authority'
import type { RootBookmarkRecord } from '../shell/src/dev-runtime/roots'
import {
  createPiHostWorkspaceFoldersKeeper,
  piHostWorkspaceFolders,
  piHostWorkspaceFoldersPath,
} from '../shell/src/pi-device/workspace-folders'
import { piHostEnvironment } from '../shell/src/pi-device/host'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

// Researcher children on this machine's Pi host read the workspace's project folders, read-only.
// The shell names those folders in a file the host rereads at every call.

const scope: DevScope = { accountId: 'acct-1', workspaceId: 'ws-1', runtimeNodeId: 'node-1' }

const root = (
  id: string,
  label: string,
  canonicalRoot: string,
  state: RootBookmarkRecord['state'] = 'active'
) => ({ id, label, canonicalRoot, state }) as unknown as RootBookmarkRecord

describe('workspace folders for the Pi host', () => {
  test('names each active project folder once, with a path-safe unique name', () => {
    const pages: Record<string, { items: RootBookmarkRecord[]; nextCursor?: string }> = {
      first: {
        items: [
          root('a', 'adea', '/work/adea'),
          root('b', 'adea', '/work/fork/adea'),
          root('c', 'old', '/work/old', 'revoked'),
          root('d', 'gone', '/work/gone', 'stale'),
        ],
        nextCursor: 'next',
      },
      next: {
        items: [
          root('e', 'a/b\\c', '/work/abc'),
          root('f', 'same', '/work/adea'),
          root('g', '..', '/work/dots'),
        ],
      },
    }
    const seen: unknown[] = []
    const folders = piHostWorkspaceFolders(
      {
        list: (input) => {
          seen.push(input)
          return { ...pages[input.cursor ?? 'first']!, observedAt: '2026-12-10T00:00:00.000Z' }
        },
      },
      scope
    )
    expect(folders).toEqual([
      { name: 'adea', path: '/work/adea' },
      { name: 'adea-2', path: '/work/fork/adea' },
      { name: 'a-b-c', path: '/work/abc' },
      { name: 'project', path: '/work/dots' },
    ])
    expect(seen).toEqual([{ scope }, { scope, cursor: 'next' }])
  })

  test('the keeper refreshes the owner-only lease and removes it when no grants remain', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-workspace-folders-'))
    const path = piHostWorkspaceFoldersPath(directory)
    let folders = [{ name: 'adea', path: '/work/adea' }]
    let tick: (() => void) | undefined
    let cleared = 0
    let now = 1_000_000
    const keeper = createPiHostWorkspaceFoldersKeeper({
      path,
      folders: () => folders,
      now: () => now,
      setTimer: (callback) => {
        tick = callback
        return 1
      },
      clearTimer: () => {
        cleared++
      },
    })
    keeper.start()
    keeper.start()
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      schemaVersion: 'pi-host-workspace-folders/v2',
      issuedAtMs: now,
      folders: [{ name: 'adea', path: '/work/adea' }],
    })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    now += 5_000
    tick!()
    expect(JSON.parse(readFileSync(path, 'utf8')).issuedAtMs).toBe(now)
    folders = []
    tick!()
    expect(existsSync(path)).toBe(false)
    folders = [{ name: 'adea', path: '/work/adea' }]
    tick!()
    expect(existsSync(path)).toBe(true)
    keeper.stop()
    expect(cleared).toBe(1)
    expect(existsSync(path)).toBe(false)
  })

  test('failed grant reads and lease writes revoke the old snapshot', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-workspace-folders-'))
    const path = piHostWorkspaceFoldersPath(directory)
    let fail = false
    let failWrite = false
    let now = 1_000_000
    const keeper = createPiHostWorkspaceFoldersKeeper({
      path,
      folders: () => {
        if (fail) throw new Error('roots unavailable')
        return [{ name: 'adea', path: '/work/adea' }]
      },
      now: () => now,
      write: (file, content) => {
        if (failWrite) throw new Error('lease update failed')
        writeFileSync(file, content)
      },
      setTimer: () => 1,
      clearTimer: () => undefined,
    })
    keeper.sync()
    fail = true
    keeper.sync()
    expect(existsSync(path)).toBe(false)
    fail = false
    keeper.sync()
    expect(existsSync(path)).toBe(true)
    now += 5_000
    failWrite = true
    keeper.sync()
    expect(existsSync(path)).toBe(false)
  })

  test('the host environment names the file only when the shell shares folders', () => {
    const seed = Buffer.alloc(32, 7)
    const identity = derivePiDeviceIdentity(seed)
    const base = {
      dataDir: '/data/pi',
      port: 3210,
      pairing: deriveLocalPiDevicePairing(seed, identity),
      localServicePublicKey: identity.localServicePublicKey,
      inherited: {},
    }
    expect(piHostEnvironment(base).PI_HOST_WORKSPACE_FOLDERS_FILE).toBeUndefined()
    expect(
      piHostEnvironment({ ...base, workspaceFoldersFile: '/data/folders.json' })
        .PI_HOST_WORKSPACE_FOLDERS_FILE
    ).toBe('/data/folders.json')
  })
})

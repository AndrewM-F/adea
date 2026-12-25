import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createIdentityCommandSurface } from '../shell/src/dev-runtime/channel/identity-commands'
import { createDesktopDevScopeSelector } from '../../web/src/lib/desktop-dev-scope'
import {
  openDesktopWorkspaceForStartup,
  prepareDeviceLocalWorkspace,
} from '../../web/src/lib/desktop-workspace-session'
import { createDesktopSessionManager } from '../../../packages/auth/src/desktop'

const directories: string[] = []
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'guest-startup-'))
  directories.push(path)
  return path
}
const offline = {
  verifySession: async () => [],
  verifyNodeEligibility: async () => {
    throw new Error('no cloud binding')
  },
}
const WORKSPACE = '00000000-0000-4000-8000-000000000012'

for (const legacy of [false, true]) {
  test(`guest startup reopens durable ${legacy ? 'existing guest selection' : 'device identity'} with zero network waits`, async () => {
    const dataDir = directory()
    let networkCalls = 0
    let setup = legacy
    const verifier = {
      verifySession: async () => {
        if (setup) return [WORKSPACE]
        networkCalls++
        return new Promise<readonly string[]>(() => {})
      },
      verifyNodeEligibility: async () => {
        throw new Error('no cloud binding')
      },
    }
    const first = createDesktopIdentityAuthority({ dataDir, verifier, readSession: () => null })
    if (legacy)
      await first.selectWorkspace({
        workspaceId: WORKSPACE,
        credential: { kind: 'temporary', credential: `adea_tmp_${'a'.repeat(43)}` },
      })
    const original = first.currentScope()
    setup = false
    const reopened = createDesktopIdentityAuthority({ dataDir, verifier, readSession: () => null })
    const commands = createIdentityCommandSurface({
      identity: reopened,
      issueRehandshake: () => {
        throw new Error('startup must not change authority')
      },
    })
    const selector = createDesktopDevScopeSelector({
      credential: () => undefined,
      invoke: async <T>(command: string) => {
        if (!commands.handles(command)) throw new Error('unexpected command')
        const result = await commands.invoke(command)
        if (!result.ok) throw new Error(result.error)
        return result.value as T
      },
    })
    const start = performance.now()
    let vaultLoads = 0
    const manager = createDesktopSessionManager({
      vault: {
        load: async () => {
          vaultLoads++
          return {
            credential: 'opaque-user-session-credential-0000001',
            expiresAt: '2030-01-01T00:00:00.000Z',
            sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
          }
        },
        save: async () => {
          throw new Error('must preserve saved credential')
        },
        clear: async () => {
          throw new Error('must preserve saved credential')
        },
      },
      broker: {
        refresh: async () => new Promise(() => {}),
        exchange: async () => {
          throw new Error('not signing in')
        },
        logout: async () => {
          throw new Error('not signing out')
        },
        revoke: async () => {
          throw new Error('not revoking')
        },
      },
    })
    let home: Awaited<ReturnType<typeof prepareDeviceLocalWorkspace>>
    let loadsWhenOpened = -1
    await openDesktopWorkspaceForStartup({
      requestIsCurrent: () => true,
      openLocal: async () => {
        home = await prepareDeviceLocalWorkspace({
          selector,
          preserveCurrentScope: true,
          requestIsCurrent: () => true,
          authorizeWorkspace: async () => undefined,
          storedTemporaryCredential: null,
        })
        loadsWhenOpened = vaultLoads
        return Boolean(home)
      },
      restore: () => manager.restore(),
      openRestored: async () => {
        throw new Error('must not replace local workspace before the restore settles')
      },
    })
    // The saved login is read only behind the open workspace; its refresh never settles here.
    expect(loadsWhenOpened).toBe(0)
    const elapsed = performance.now() - start
    expect(home?.workspace.id).toBe(original.workspaceId)
    expect(reopened.currentScope()).toEqual(original)
    expect(home?.deviceLocal).toBe(true)
    const releaseConfig = await Bun.file(new URL('../release-config.json', import.meta.url)).json()
    expect(releaseConfig.offlinePolicy).toEqual({
      kind: 'standalone',
      marker: home?.workspace.name,
    })
    expect(networkCalls).toBe(0)
    expect(elapsed).toBeLessThan(1000)
    console.info(
      `Guest startup ${legacy ? 'retained' : 'fresh'}: ${elapsed.toFixed(2)}ms, network calls=${networkCalls}`
    )
  })
}

test('an expired retained guest scope is refused without clearing it or doing a network wait', async () => {
  let now = Date.now()
  let networkCalls = 0
  const identity = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir: directory(),
    now: () => now,
    verifier: {
      verifySession: async () => {
        networkCalls++
        return [WORKSPACE]
      },
      verifyNodeEligibility: async () => undefined,
    },
  })
  await identity.selectWorkspace({
    workspaceId: WORKSPACE,
    credential: { kind: 'temporary', credential: `adea_tmp_${'b'.repeat(43)}` },
  })
  const selected = identity.currentScope()
  now += 7 * 24 * 60 * 60 * 1000
  const surface = createIdentityCommandSurface({
    identity,
    issueRehandshake: () => {
      throw new Error('must not switch')
    },
  })
  const result = await surface.invoke('desktop_identity_startup_scope')
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error).toContain('workspace_unavailable')
  expect(identity.currentScope()).toEqual(selected)
  expect(networkCalls).toBe(1)
  // The ordinary credential-based selection can refresh the SAME workspace.
  await identity.selectWorkspace({
    workspaceId: WORKSPACE,
    credential: { kind: 'temporary', credential: `adea_tmp_${'b'.repeat(43)}` },
  })
  expect((await surface.invoke('desktop_identity_startup_scope')).ok).toBe(true)
  expect(identity.currentScope()).toEqual(selected)
})

test('a damaged identity file keeps the identity, and so every project filed under it', () => {
  const dataDir = directory()
  const file = join(dataDir, 'dev-runtime', 'identity', 'local.json')
  const open = () =>
    createDesktopIdentityAuthority({ dataDir, verifier: offline, readSession: () => null })
  const original = open().currentScope()
  for (const damage of ['', '{"schemaVersion":1,"rec', 'null']) {
    writeFileSync(file, damage)
    expect(open().currentScope()).toEqual(original)
    // The file is whole again, so the next start needs no copy.
    expect(JSON.parse(readFileSync(file, 'utf8')).records[0].scope).toEqual(original)
  }
  // An install from before the copy existed gets one at its next start.
  rmSync(join(dataDir, 'dev-runtime', 'identity', 'local-copy.json'))
  open()
  writeFileSync(file, '')
  expect(open().currentScope()).toEqual(original)
})

test('damaged remembered selections are set aside, and the shell starts signed out of them', () => {
  const dataDir = directory()
  const folder = join(dataDir, 'dev-runtime', 'identity')
  const open = () =>
    createDesktopIdentityAuthority({ dataDir, verifier: offline, readSession: () => null })
  const original = open().currentScope()
  for (const name of ['binding.json', 'memberships.json', 'device-scope.json'])
    writeFileSync(join(folder, name), '')
  const identity = open()
  expect(identity.identityKind()).toBe('guest')
  expect(identity.currentScope()).toEqual(original)
  expect(readdirSync(folder).filter((name) => name.includes('.corrupt-'))).toHaveLength(3)
})

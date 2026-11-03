import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createIdentityCommandSurface } from '../shell/src/dev-runtime/channel/identity-commands'
import { createDesktopDevScopeSelector } from '../../web/src/lib/desktop-dev-scope'
import { prepareDeviceLocalWorkspace } from '../../web/src/lib/desktop-workspace-session'

const directories: string[] = []
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'guest-startup-'))
  directories.push(path)
  return path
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
    const first = createDesktopIdentityAuthority({ dataDir, verifier })
    if (legacy)
      await first.selectWorkspace({
        workspaceId: WORKSPACE,
        credential: { kind: 'temporary', credential: `adea_tmp_${'a'.repeat(43)}` },
      })
    const original = first.currentScope()
    setup = false
    const reopened = createDesktopIdentityAuthority({ dataDir, verifier })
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
    const home = await prepareDeviceLocalWorkspace({
      selector,
      preserveCurrentScope: true,
      requestIsCurrent: () => true,
      authorizeWorkspace: async () => undefined,
      storedTemporaryCredential: null,
    })
    const elapsed = performance.now() - start
    expect(home?.workspace.id).toBe(original.workspaceId)
    expect(reopened.currentScope()).toEqual(original)
    expect(home?.deviceLocal).toBe(true)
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

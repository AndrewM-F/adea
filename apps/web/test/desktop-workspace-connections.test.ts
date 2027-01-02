import { describe, expect, test } from 'bun:test'

import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

import { createDesktopWorkspaceConnectionsService } from '../src/lib/desktop-workspace-connections'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-00000000000a',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const REF_ID = '00000000-0000-4000-8000-0000000000c1'
const PROFILE_ID = '00000000-0000-4000-8000-0000000000d1'

const connections = (version: number, extra: Record<string, unknown> = {}) => ({
  scope: SCOPE,
  gitHosting: [],
  harnessAccounts: [],
  version,
  availableHarnesses: [
    {
      harnessId: 'pi',
      displayName: 'Pi',
      accountHosts: ['api.anthropic.com', 'api.openai.com'],
      auth: 'ready',
    },
  ],
  ...extra,
})

type RuntimeCounts = {
  ready: number
  state: number
  scope: number
  execute: number
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function runtimeWith(
  answer: (command: DevCommand) => unknown | Promise<unknown>,
  options: { ready?: boolean; readyPromise?: Promise<void> } = {}
): { runtime: DevRuntimeService; commands: DevCommand[]; counts: RuntimeCounts } {
  const commands: DevCommand[] = []
  const counts: RuntimeCounts = { ready: 0, state: 0, scope: 0, execute: 0 }
  const runtime: DevRuntimeService = {
    get ready() {
      counts.ready += 1
      return options.readyPromise
    },
    state: () => {
      counts.state += 1
      return options.ready === false
        ? { status: 'unavailable', reason: 'capability_unavailable' }
        : { status: 'ready' }
    },
    preferenceScope: () => {
      counts.scope += 1
      return options.ready === false ? undefined : SCOPE
    },
    capabilitySnapshot: async () => {
      throw new Error('unused')
    },
    async execute(command): Promise<DevReply> {
      counts.execute += 1
      commands.push(command)
      const value = await answer(command)
      if (value instanceof Error)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: value.message as never,
            retryable: false,
            message: value.message,
            observedAt: new Date().toISOString(),
          },
        }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
        observedAt: new Date().toISOString(),
      }
    },
  }
  return { runtime, commands, counts }
}

const profileFixture = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  harnessId: 'pi',
  label: 'Work',
  credentialRefId: REF_ID,
  version: 1,
  ...extra,
})

const credentialRefFixture = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  scope: SCOPE,
  label: 'Anthropic',
  host: 'api.anthropic.com',
  kind: 'other',
  state: 'ready',
  version: 1,
  ...extra,
})

function loadRuntime(
  options: {
    connections?: (command: DevCommand) => unknown | Promise<unknown>
    profiles?: (command: DevCommand) => unknown | Promise<unknown>
    credentialRefs?: (command: DevCommand) => unknown | Promise<unknown>
    other?: (command: DevCommand) => unknown | Promise<unknown>
    settings?: { readyPromise?: Promise<void> }
  } = {}
) {
  return runtimeWith((command) => {
    if (command.operation === 'dev.connections.get')
      return options.connections?.(command) ?? connections(1)
    if (command.operation === 'dev.harness.accountProfiles.list')
      return options.profiles?.(command) ?? { items: [profileFixture(PROFILE_ID)] }
    if (command.operation === 'dev.repo.credentialRefs')
      return options.credentialRefs?.(command) ?? { items: [credentialRefFixture(REF_ID)] }
    if (options.other) return options.other(command)
    return new Error('unexpected_operation')
  }, options.settings)
}

describe('desktop workspace connections bridge', () => {
  test('load reads bindings, profiles, and credential refs on the runtime scope', async () => {
    const { runtime, commands } = runtimeWith((command) => {
      if (command.operation === 'dev.connections.get') return connections(2)
      if (command.operation === 'dev.harness.accountProfiles.list')
        return {
          items: [
            {
              id: PROFILE_ID,
              harnessId: 'pi',
              label: 'Work',
              credentialRefId: REF_ID,
              version: 1,
            },
          ],
          observedAt: new Date().toISOString(),
        }
      return {
        items: [
          {
            id: REF_ID,
            scope: SCOPE,
            label: 'Anthropic',
            host: 'api.anthropic.com',
            kind: 'other',
            state: 'ready',
            version: 1,
          },
        ],
        observedAt: new Date().toISOString(),
      }
    })
    const snapshot = await createDesktopWorkspaceConnectionsService(runtime).load()
    expect(snapshot.connections.version).toBe(2)
    expect(snapshot.profiles.map((profile) => profile.id)).toEqual([PROFILE_ID])
    expect(snapshot.credentialRefs.map((ref) => ref.id)).toEqual([REF_ID])
    expect(commands.map((command) => command.operation).toSorted()).toEqual([
      'dev.connections.get',
      'dev.harness.accountProfiles.list',
      'dev.repo.credentialRefs',
    ])
    for (const command of commands) expect(command.scope).toEqual(SCOPE)
  })

  test('mutations send the registry body exactly and decode the reply strictly', async () => {
    const { runtime, commands } = runtimeWith(() => connections(3))
    const service = createDesktopWorkspaceConnectionsService(runtime)
    const result = await service.setGitHosting({
      host: 'github.com',
      credentialRefId: null,
      expectedVersion: 2,
    })
    expect(result.version).toBe(3)
    expect(commands[0]).toMatchObject({
      operation: 'dev.connections.setGitHosting',
      body: { host: 'github.com', credentialRefId: null, expectedVersion: 2 },
      capabilities: ['dev.repo.manage'],
    })
    await service.setHarnessAccount({ harnessId: 'pi', profileId: PROFILE_ID, expectedVersion: 3 })
    expect(commands[1]).toMatchObject({
      operation: 'dev.connections.setHarnessAccount',
      body: { harnessId: 'pi', profileId: PROFILE_ID, expectedVersion: 3 },
    })
  })

  test('a reply that fails strict decode fails closed as corrupt_state', async () => {
    const { runtime } = runtimeWith(() => connections(1, { secret: 'smuggled' }))
    await expect(createDesktopWorkspaceConnectionsService(runtime).load()).rejects.toMatchObject({
      code: 'corrupt_state',
    })
  })

  test('typed refusals surface verbatim and an unbound runtime is unavailable', async () => {
    const { runtime } = runtimeWith(() => new Error('stale_version'))
    await expect(
      createDesktopWorkspaceConnectionsService(runtime).setGitHosting({
        host: 'github.com',
        credentialRefId: REF_ID,
        expectedVersion: 0,
      })
    ).rejects.toMatchObject({ code: 'stale_version' })

    const unbound = runtimeWith(() => connections(0), { ready: false })
    await expect(
      createDesktopWorkspaceConnectionsService(unbound.runtime).load()
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    expect(unbound.commands).toHaveLength(0)
  })

  test('coalesces concurrent loads, awaits ready once, and still refreshes sequentially', async () => {
    const { runtime, commands, counts } = loadRuntime({
      settings: { readyPromise: Promise.resolve() },
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    const first = service.load()
    const second = service.load()
    expect(second).toBe(first)
    const [left, right] = await Promise.all([first, second])
    expect(left).toBe(right)
    expect(left.profiles.map((entry) => entry.id)).toEqual([PROFILE_ID])
    expect(counts).toEqual({ ready: 1, state: 3, scope: 3, execute: 3 })
    expect(commands.map((command) => command.operation).toSorted()).toEqual([
      'dev.connections.get',
      'dev.harness.accountProfiles.list',
      'dev.repo.credentialRefs',
    ])

    await service.load()
    expect(counts).toEqual({ ready: 2, state: 6, scope: 6, execute: 6 })
  })

  test('coalesces concurrent harness update checks without caching sequential checks', async () => {
    let checks = 0
    const { runtime, commands } = runtimeWith((command) => {
      if (command.operation === 'dev.harness.updateCheck') {
        checks += 1
        return connections(checks)
      }
      return new Error('unexpected_operation')
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    const [first, second] = await Promise.all([
      service.checkHarnessUpdates!(),
      service.checkHarnessUpdates!(),
    ])
    expect(first).toBe(second)
    expect(first.version).toBe(1)
    expect(commands).toHaveLength(1)
    expect((await service.checkHarnessUpdates!()).version).toBe(2)
    expect(commands).toHaveLength(2)
  })

  test('a mutation invalidates an in-flight load so read-after-write reads fresh state', async () => {
    const firstConnections = deferred<unknown>()
    let served = false
    const { runtime, commands } = loadRuntime({
      connections: () => {
        if (served) return connections(2)
        served = true
        return firstConnections.promise
      },
      other: (command) =>
        command.operation === 'dev.connections.setGitHosting'
          ? connections(2)
          : new Error('unexpected_operation'),
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    const staleLoad = service.load()
    await Promise.resolve()
    expect(commands).toHaveLength(3)

    await service.setGitHosting({
      host: 'github.com',
      credentialRefId: REF_ID,
      expectedVersion: 1,
    })
    expect(commands).toHaveLength(4)

    const freshLoad = await service.load()
    expect(freshLoad.connections.version).toBe(2)
    expect(commands).toHaveLength(7)
    firstConnections.resolve(connections(1))
    const stale = await staleLoad
    expect(stale.connections.version).toBe(1)
  })

  test('a load after an install finished joins no read from before it', async () => {
    const gate = deferred<void>()
    let installed = false
    const { runtime } = runtimeWith(async (command) => {
      if (command.operation === 'dev.connections.get')
        return connections(1, installed ? {} : { availableHarnesses: [] })
      if (command.operation === 'dev.harness.installStatus')
        return {
          scope: SCOPE,
          harnessId: 'pi',
          state: 'ready',
          installationId: REF_ID,
          version: '1.2.3',
          observedAt: new Date().toISOString(),
        }
      if (command.operation === 'dev.repo.credentialRefs') await gate.promise
      return { items: [], observedAt: new Date().toISOString() }
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    const before = service.load()
    await new Promise((resolve) => setTimeout(resolve, 5))
    installed = true
    expect((await service.installHarness!.status('pi')).state).toBe('ready')
    const after = service.load()
    gate.resolve()
    expect((await before).connections.availableHarnesses).toEqual([])
    expect((await after).connections.availableHarnesses.map((entry) => entry.harnessId)).toEqual([
      'pi',
    ])
  })

  test('a rejected load is not cached and the next load tries again', async () => {
    let fail = true
    const { runtime, commands } = loadRuntime({
      connections: () => connections(1, fail ? { secret: 'smuggled' } : {}),
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    await expect(service.load()).rejects.toMatchObject({ code: 'corrupt_state' })
    fail = false
    const snapshot = await service.load()
    expect(snapshot.connections.version).toBe(1)
    expect(commands).toHaveLength(6)
  })

  test('paginated lists preserve order, bound the walk, and fail closed on any page item', async () => {
    const profileIds = [
      '00000000-0000-4000-8000-0000000000f1',
      '00000000-0000-4000-8000-0000000000f2',
      '00000000-0000-4000-8000-0000000000f3',
    ]
    const refIds = ['00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e2']
    const { runtime, commands } = loadRuntime({
      profiles: (command) =>
        command.body.cursor === undefined
          ? { items: [profileFixture(profileIds[0]!)], nextCursor: 'profiles-2' }
          : { items: [profileFixture(profileIds[1]!), profileFixture(profileIds[2]!)] },
      credentialRefs: (command) =>
        command.body.cursor === undefined
          ? { items: [credentialRefFixture(refIds[0]!)], nextCursor: 'refs-2' }
          : { items: [credentialRefFixture(refIds[1]!)] },
    })
    const snapshot = await createDesktopWorkspaceConnectionsService(runtime).load()
    expect(snapshot.profiles.map((entry) => entry.id)).toEqual(profileIds)
    expect(snapshot.credentialRefs.map((entry) => entry.id)).toEqual(refIds)
    expect(commands).toHaveLength(5)

    const badProfile = loadRuntime({
      profiles: (command) =>
        command.body.cursor === undefined
          ? { items: [profileFixture(profileIds[0]!)], nextCursor: 'profiles-2' }
          : { items: [profileFixture(profileIds[1]!, { secret: 'smuggled' })] },
    })
    await expect(
      createDesktopWorkspaceConnectionsService(badProfile.runtime).load()
    ).rejects.toMatchObject({ code: 'corrupt_state' })

    const badCredential = loadRuntime({
      credentialRefs: () => ({ items: [credentialRefFixture(refIds[0]!, { secret: 'smuggled' })] }),
    })
    await expect(
      createDesktopWorkspaceConnectionsService(badCredential.runtime).load()
    ).rejects.toMatchObject({ code: 'corrupt_state' })

    const badPage = loadRuntime({ profiles: () => ({ items: 'not-an-array' }) })
    await expect(
      createDesktopWorkspaceConnectionsService(badPage.runtime).load()
    ).rejects.toMatchObject({ code: 'corrupt_state', message: 'listing failed strict decoding' })

    let pagesRead = 0
    const maxPages = loadRuntime({
      profiles: () => {
        pagesRead += 1
        return { items: [], nextCursor: `page-${pagesRead}` }
      },
    })
    const bounded = await createDesktopWorkspaceConnectionsService(maxPages.runtime).load()
    expect(bounded.profiles).toEqual([])
    expect(pagesRead).toBe(10)
  })

  test('launch defaults and install actions validate strictly and send exact bodies', async () => {
    const validDefaults = {
      skipPermissions: true,
      fullscreen: false,
      extraFlags: [{ family: 'pi', flags: '--foo' }],
      version: 4,
    }
    const { runtime, commands } = runtimeWith((command) => {
      if (command.operation === 'dev.harness.launchDefaults') return validDefaults
      if (command.operation === 'dev.harness.launchDefaultsUpdate')
        return { ...validDefaults, version: 5 }
      if (
        command.operation === 'dev.harness.install' ||
        command.operation === 'dev.harness.installStatus'
      )
        return {
          scope: SCOPE,
          harnessId: 'pi',
          state: 'ready',
          installationId: REF_ID,
          version: '1.2.3',
          observedAt: new Date().toISOString(),
        }
      return new Error('unexpected_operation')
    })
    const service = createDesktopWorkspaceConnectionsService(runtime)
    expect(await service.launchDefaults!.read()).toEqual(validDefaults)
    expect(
      await service.launchDefaults!.update({
        skipPermissions: false,
        extraFlags: { family: 'pi', flags: '--bar' },
        expectedVersion: 4,
      })
    ).toEqual({ ...validDefaults, version: 5 })
    expect(commands[1]?.body).toEqual({
      skipPermissions: false,
      family: 'pi',
      extraFlags: '--bar',
      expectedVersion: 4,
    })
    expect((await service.installHarness!.status('pi')).state).toBe('ready')
    expect((await service.installHarness!.install('pi')).version).toBe('1.2.3')

    const malformedDefaults = runtimeWith(() => ({
      ...validDefaults,
      extraFlags: [{ family: 'pi' }],
    }))
    await expect(
      createDesktopWorkspaceConnectionsService(malformedDefaults.runtime).launchDefaults!.read()
    ).rejects.toMatchObject({ code: 'corrupt_state' })

    const malformedInstall = runtimeWith(() => ({ scope: SCOPE, harnessId: 'pi', state: 'ready' }))
    await expect(
      createDesktopWorkspaceConnectionsService(malformedInstall.runtime).installHarness!.status(
        'pi'
      )
    ).rejects.toThrow()
  })
})

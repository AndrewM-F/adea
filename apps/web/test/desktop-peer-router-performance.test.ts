import { describe, expect, spyOn, test } from 'bun:test'

import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type {
  DevCommand,
  DevReply,
  DevStreamGrant,
  PeerMachine,
  Scope,
} from '@adea-ai/types/dev-runtime'
import type { AccountPeerMachine } from '@adea-ai/workspace-ui/account-peer-link'

import { createPeerRouter } from '../src/lib/desktop-peer-router'

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001'
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000002'
const SELF: Scope = {
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
const scopeAt = (value: number): Scope => ({
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
  runtimeNodeId: uuid(value),
})

const observedAt = '2026-01-01T00:00:00.000Z'
const ok = (command: DevCommand, value: unknown): DevReply => ({
  schemaVersion: 1,
  operation: command.operation,
  requestId: command.requestId,
  ok: true,
  value,
  observedAt,
})

function shellFixture(peers: () => readonly PeerMachine[]) {
  const sent: DevCommand[] = []
  const peerCalls: Array<{ machineId: string; peerOperation: string; body: any }> = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    sent.push(command)
    if (command.operation === 'dev.peer.list') return ok(command, { items: peers(), observedAt })
    if (command.operation === 'dev.peer.exec') {
      const body = command.body as { machineId: string; peerOperation: string; body: any }
      peerCalls.push(body)
      if (body.peerOperation === 'peer.terminal.write')
        return ok(command, { written: atob(body.body.data as string).length })
      if (body.peerOperation === 'peer.terminal.read')
        return ok(command, { sequence: '0', nextSequence: '0', data: '', closed: 'exited' })
      return ok(command, { items: [], observedAt })
    }
    return ok(command, { local: true })
  }
  return { execute, sent, peerCalls }
}

const liveMachine = (index: number, scope: Scope): PeerMachine => ({
  machineId: `direct-${index}`,
  name: `Machine ${index}`,
  via: 'direct',
  state: 'reachable',
  grant: 'live',
  access: 'full',
  scope,
  label: `Machine ${index}`,
})

const listCommand = () => buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} })

const observedObject = <T extends object>(value: T, onRead: () => void): T =>
  new Proxy(value, {
    get(target, property, receiver) {
      onRead()
      return Reflect.get(target, property, receiver)
    },
  })

const routeCommand = (scope: Scope) =>
  buildDevCommand({ operation: 'dev.session.list', scope, body: {} })

const accountSessionsCommand = () =>
  buildDevCommand({
    operation: 'dev.peer.sessions',
    scope: SELF,
    body: { machineId: 'account:a' },
  })

const accountHello = (scope: Scope) => ({
  kind: 'answered' as const,
  status: 200,
  body: { scope, label: 'Account', access: 'full' },
})

describe('desktop peer router hot path bounds', () => {
  test('routes among a large peer list without rescanning it per command', async () => {
    let machineReads = 0
    let scopeReads = 0

    const liveScopes: Scope[] = []
    const liveMachineIds: string[] = []
    const peers: PeerMachine[] = []
    for (let index = 0; index < 1500; index++) {
      const scope = observedObject(scopeAt(0x1000 + index), () => (scopeReads += 1))
      if (index % 250 === 0 || index === 1490) {
        liveScopes.push(scope)
        liveMachineIds.push(`direct-${index}`)
        peers.push(observedObject(liveMachine(index, scope), () => (machineReads += 1)))
      } else {
        peers.push(
          observedObject(
            {
              machineId: `direct-${index}`,
              name: `Machine ${index}`,
              via: 'direct',
              state: 'reachable',
              grant: 'unknown',
            } satisfies PeerMachine,
            () => (machineReads += 1)
          )
        )
      }
    }
    const host = shellFixture(() => peers)
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    await router.execute(listCommand())

    const target = liveScopes.at(-1)!
    await router.execute(routeCommand(target))
    machineReads = 0
    scopeReads = 0
    const reply = await router.execute(routeCommand(target))
    expect(reply).toMatchObject({ ok: true })
    expect(host.peerCalls.at(-1)).toMatchObject({ machineId: 'direct-1490' })
    expect(machineReads).toBeLessThanOrEqual(4)
    expect(scopeReads).toBeLessThanOrEqual(16)

    machineReads = 0
    scopeReads = 0
    const peerCallsBefore = host.peerCalls.length
    for (const scope of liveScopes) await router.execute(routeCommand(scope))
    expect(machineReads).toBeLessThanOrEqual(liveScopes.length * 2)
    expect(scopeReads).toBeLessThanOrEqual(liveScopes.length * 16)
    expect(host.peerCalls.slice(peerCallsBefore).map((call) => call.machineId)).toEqual(
      liveMachineIds
    )
  })

  test('keeps first-listed duplicate-scope selection across peer updates and revocations', async () => {
    const scope = scopeAt(0x2000)
    const first: PeerMachine = {
      machineId: 'first',
      name: 'First',
      via: 'direct',
      state: 'reachable',
      grant: 'live',
      access: 'full',
      scope,
      label: 'First',
    }
    const second: PeerMachine = { ...first, machineId: 'second', name: 'Second' }
    let peers: PeerMachine[] = [first, second]
    const host = shellFixture(() => peers)
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    await router.execute(listCommand())
    const command = buildDevCommand({ operation: 'dev.session.list', scope, body: {} })
    await router.execute(command)
    expect(host.peerCalls.at(-1)?.machineId).toBe('first')

    peers = [second, first]
    await router.execute(listCommand())
    await router.execute(command)
    expect(host.peerCalls.at(-1)?.machineId).toBe('second')

    // Mutating a grant in place must be noticed: the next live machine in order is selected.
    second.grant = 'revoked'
    await router.execute(listCommand())
    await router.execute(command)
    expect(host.peerCalls.at(-1)?.machineId).toBe('first')
    ;(first as { grant: PeerMachine['grant'] }).grant = 'revoked'
    await router.execute(listCommand())
    const revoked = await router.execute(command)
    expect(revoked).toMatchObject({
      ok: false,
      error: { code: 'permission_denied', retryable: false },
    })
  })

  test('refuses unknown and revoked scopes among a large list with bounded work', async () => {
    const live = liveMachine(0, scopeAt(0x3000))
    const revokedScope = scopeAt(0x3999)
    const revoked: PeerMachine = {
      machineId: 'revoked-last',
      name: 'Revoked Last',
      via: 'direct',
      state: 'reachable',
      grant: 'revoked',
      scope: revokedScope,
    }
    const filler: PeerMachine[] = Array.from({ length: 1400 }, (_, index) => ({
      machineId: `filler-${index}`,
      name: `Filler ${index}`,
      via: 'direct',
      state: 'reachable',
      grant: 'unknown',
    }))
    let machineReads = 0
    const peers: PeerMachine[] = [live, ...filler, revoked].map(
      (item) =>
        new Proxy(item, {
          get(target, property, receiver) {
            machineReads += 1
            return Reflect.get(target, property, receiver)
          },
        })
    )
    const host = shellFixture(() => peers)
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    await router.execute(listCommand())
    // Warm the route table once; later lookups must stay bounded by the target bucket.
    await router.execute(
      buildDevCommand({ operation: 'dev.session.list', scope: live.scope!, body: {} })
    )

    machineReads = 0
    const revokedReply = await router.execute(
      buildDevCommand({ operation: 'dev.session.list', scope: revokedScope, body: {} })
    )
    expect(revokedReply).toMatchObject({
      ok: false,
      error: { code: 'permission_denied', retryable: false },
    })
    expect(machineReads).toBeLessThanOrEqual(8)

    const sentBefore = host.sent.length
    machineReads = 0
    const unknownReply = await router.execute(
      buildDevCommand({
        operation: 'dev.session.list',
        scope: scopeAt(0xdead),
        body: {},
      })
    )
    expect(unknownReply).toMatchObject({
      ok: false,
      error: { code: 'identity_mismatch', retryable: false },
    })
    expect(host.sent).toHaveLength(sentBefore)
    expect(machineReads).toBeLessThanOrEqual(4)
  })

  test('mints terminal grants with bounded expiry parsing and drops expired grants', async () => {
    const peerScope = scopeAt(0x4000)
    const host = shellFixture(() => [liveMachine(1, peerScope)])
    let now = 1_000_000
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      now: () => now,
    })
    await router.execute(listCommand())

    const originalParse = Date.parse
    let parses = 0
    Date.parse = (value: string) => {
      parses += 1
      return originalParse.call(Date, value)
    }
    const grants: DevStreamGrant[] = []
    try {
      for (let index = 0; index < 100; index++) {
        now += 100
        const reply = await router.execute(
          buildDevCommand({
            operation: 'dev.terminal.input',
            scope: peerScope,
            resource: { kind: 'terminal', id: 't1', generation: index },
            body: {
              terminalId: 't1',
              expectedGeneration: index,
              direction: 'write',
              fromSequence: '0',
            },
          })
        )
        if (!reply.ok) throw new Error('grant refused')
        grants.push(reply.value as DevStreamGrant)
      }
    } finally {
      Date.parse = originalParse
    }
    // One parse per minted grant, not one per previously minted grant.
    expect(parses).toBeLessThanOrEqual(100)
    expect(grants).toHaveLength(100)
    expect(new Set(grants.map((grant) => grant.expiresAt)).size).toBe(100)

    now += 5 * 60_000 + 1_000
    const fresh = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.input',
        scope: peerScope,
        resource: { kind: 'terminal', id: 't1', generation: 100 },
        body: {
          terminalId: 't1',
          expectedGeneration: 100,
          direction: 'write',
          fromSequence: '0',
        },
      })
    )
    if (!fresh.ok) throw new Error('grant refused')
    const connect = (grant: DevStreamGrant) =>
      router.streams(undefined).connect(grant, { onFrame: () => {}, onClose: () => {} })
    expect(() => connect(grants[0]!)).toThrow('streams are unavailable')
    const socket = connect(fresh.value as DevStreamGrant)
    socket.close(1000, 'done')
  })

  test.each([false, true])(
    'peer terminal grants expire at attach without another mint (local fallback: %s)',
    async (hasBase) => {
      const peerScope = scopeAt(0x4100)
      const host = shellFixture(() => [liveMachine(1, peerScope)])
      let now = 1_000_000
      const router = createPeerRouter({ execute: host.execute, self: () => SELF, now: () => now })
      await router.execute(listCommand())

      const mint = async () => {
        const reply = await router.execute(
          buildDevCommand({
            operation: 'dev.terminal.attach',
            scope: peerScope,
            resource: { kind: 'terminal', id: 't1', generation: 2 },
            body: { terminalId: 't1', expectedGeneration: 2, direction: 'read', fromSequence: '0' },
          })
        )
        if (!reply.ok) throw new Error('grant refused')
        return reply.value as DevStreamGrant
      }
      const beforeDeadline = await mint()
      const atDeadline = await mint()
      const expired = await mint()
      const expiresAt = Date.parse(expired.expiresAt)
      const fallbackGrants: DevStreamGrant[] = []
      const fallbackSocket = { open: true, send() {}, close() {} }
      const base = {
        connect(grant: DevStreamGrant) {
          fallbackGrants.push(grant)
          return fallbackSocket
        },
      }
      const transport = router.streams(hasBase ? base : undefined)
      const handlers = { onFrame() {}, onClose() {} }

      // Match the shell's attach authority: the expiry timestamp itself is still valid.
      for (const [at, grant] of [
        [expiresAt - 1, beforeDeadline],
        [expiresAt, atDeadline],
      ] as const) {
        now = at
        const frames: string[] = []
        const closed = new Promise<string>((resolve) => {
          transport.connect(grant, {
            onFrame(frame) {
              frames.push(frame.type)
            },
            onClose(_code, reason) {
              resolve(reason)
            },
          })
        })
        expect(await closed).toBe('exited')
        expect(frames).toEqual(['opened', 'close'])
      }

      // No additional mint has run to prune the cached grant.
      now = expiresAt + 1
      const expiredFrames: string[] = []
      const expiredClosed = Promise.withResolvers<string>()
      let result: ReturnType<typeof transport.connect> | undefined
      let caught: unknown
      try {
        result = transport.connect(expired, {
          onFrame(frame) {
            expiredFrames.push(frame.type)
          },
          onClose(_code, reason) {
            expiredClosed.resolve(reason)
          },
        })
      } catch (error) {
        caught = error
      }
      // If an expired grant incorrectly opens the peer socket, wait for the fake read to finish.
      if (result && result !== fallbackSocket) await expiredClosed.promise
      expect(host.peerCalls.map((call) => call.peerOperation)).toEqual([
        'peer.terminal.read',
        'peer.terminal.read',
      ])
      expect(expiredFrames).toEqual([])

      if (hasBase) {
        expect(caught).toBeUndefined()
        expect(result).toBe(fallbackSocket)
        expect(fallbackGrants).toEqual([expired])
        // Already-consumed and genuinely local grants keep their existing fallback behavior.
        expect(transport.connect(beforeDeadline, handlers)).toBe(fallbackSocket)
        const local = { ...beforeDeadline, grantId: uuid(0x4101), scope: SELF }
        expect(transport.connect(local, handlers)).toBe(fallbackSocket)
        expect(fallbackGrants).toEqual([expired, beforeDeadline, local])
      } else {
        expect(result).toBeUndefined()
        expect(caught).toBeInstanceOf(Error)
        expect((caught as Error).message).toBe('streams are unavailable')
        expect(() => transport.connect(beforeDeadline, handlers)).toThrow('streams are unavailable')
      }
    }
  )

  test('names sessions without copying an already named page or untouched items', async () => {
    const accountScope = scopeAt(0x5000)
    const host = shellFixture(() => [])
    let page: { items: Array<{ id?: unknown; displayName?: unknown }>; observedAt: string } = {
      items: Array.from({ length: 500 }, (_, index) => ({
        id: `s-${index}`,
        displayName: `Session ${index}`,
      })),
      observedAt,
    }
    const link = {
      machines: async (): Promise<AccountPeerMachine[]> => [
        { machineId: 'account:a', name: 'Account A', state: 'online' },
      ],
      send: async (_machineId: string, request: { operation: string }) => {
        if (request.operation === 'peer.hello')
          return {
            kind: 'answered' as const,
            status: 200,
            body: { scope: accountScope, label: 'Account A', access: 'full' },
          }
        if (request.operation === 'dev.session.list')
          return { kind: 'answered' as const, status: 200, body: { ok: true, value: page } }
        return { kind: 'answered' as const, status: 200, body: { ok: true, value: {} } }
      },
    }
    let names = 0
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => link,
      nameSession: (sessionId) => {
        names += 1
        return `Named ${sessionId}`
      },
    })
    await router.execute(listCommand())

    let ownKeys = 0
    const observedPage = new Proxy(page, {
      ownKeys(target) {
        ownKeys += 1
        return Reflect.ownKeys(target)
      },
    })
    page = observedPage as typeof page
    const namedReply = await router.execute(accountSessionsCommand())
    expect(namedReply).toMatchObject({ ok: true })
    expect((namedReply as { value: unknown }).value).toBe(observedPage)
    expect(ownKeys).toBe(0)
    expect(names).toBe(0)

    // Mixed page: only blank/missing names are cloned and named; existing items keep identity.
    const itemOwnKeys = new Map<string, number>()
    const observeItem = <T extends object>(value: T, key: string): T =>
      new Proxy(value, {
        ownKeys(target) {
          itemOwnKeys.set(key, (itemOwnKeys.get(key) ?? 0) + 1)
          return Reflect.ownKeys(target)
        },
      })
    const existing = observeItem({ id: 'existing', displayName: ' Existing ' }, 'existing')
    const unnamed = observeItem({ id: 'unnamed' }, 'unnamed')
    const blank = observeItem({ id: 'blank', displayName: '   ' }, 'blank')
    const invalid = observeItem({ id: 42 }, 'invalid')
    const mixedPage = {
      items: [existing, unnamed, blank, invalid],
      observedAt,
    }
    page = new Proxy(mixedPage, {
      ownKeys(target) {
        ownKeys += 1
        return Reflect.ownKeys(target)
      },
    })
    ownKeys = 0
    names = 0
    const mixed = await router.execute(accountSessionsCommand())
    expect(mixed).toMatchObject({ ok: true })
    const value = (mixed as { value: { items: any[] } }).value
    expect(ownKeys).toBe(1)
    expect(names).toBe(2)
    expect(value.items[0]).toBe(existing)
    expect(value.items[1]).toEqual({ id: 'unnamed', displayName: 'Named unnamed' })
    expect(value.items[2]).toEqual({ id: 'blank', displayName: 'Named blank' })
    expect(value.items[3]).toBe(invalid)
    expect(itemOwnKeys.get('existing') ?? 0).toBe(0)
    expect(itemOwnKeys.get('unnamed')).toBe(1)
    expect(itemOwnKeys.get('blank')).toBe(1)
    expect(itemOwnKeys.get('invalid') ?? 0).toBe(0)
  })
})

const makeAccountFixture = () => {
  let self = SELF
  let helloRevoked = false
  const directScopes = [scopeAt(0x1001), scopeAt(0x1002)]
  const direct: PeerMachine[] = directScopes.map((scope, index) => ({
    machineId: `direct-${index}`,
    name: `Direct ${index}`,
    via: 'direct',
    state: 'reachable',
    grant: 'live',
    access: 'full',
    scope,
    label: `Direct ${index}`,
  }))
  const accountScopes = Array.from({ length: 160 }, (_, index) => scopeAt(0x6000 + index))
  const machines: AccountPeerMachine[] = accountScopes.map((_, index) => ({
    machineId: `account:${index}`,
    name: `Account ${index}`,
    state: index % 4 === 0 ? 'offline' : 'online',
    ...(index === 0 ? { install: { kind: 'desktop' as const, version: '0.158.0' } } : {}),
  }))
  let helloCount = 0
  let machineListCalls = 0
  const link = {
    machines: async () => {
      machineListCalls += 1
      return machines
    },
    send: async (machineId: string, request: { operation: string }) => {
      if (request.operation === 'peer.hello') {
        helloCount += 1
        if (helloRevoked && machineId === 'account:2')
          return {
            kind: 'refused' as const,
            reason: 'revoked' as const,
            code: 'CONTROL_GRANT_REVOKED',
          }
        const index = Number(machineId.slice('account:'.length))
        return accountHello(accountScopes[index]!)
      }
      if (machineId === 'account:2')
        return {
          kind: 'refused' as const,
          reason: 'revoked' as const,
          code: 'CONTROL_GRANT_REVOKED',
        }
      return { kind: 'answered' as const, status: 200, body: { ok: true, value: { items: [] } } }
    },
  }
  const host = shellFixture(() => direct)
  const router = createPeerRouter({
    execute: host.execute,
    self: () => self,
    account: () => link,
    now: () => 1_000_000,
  })
  return {
    router,
    direct,
    machines,
    accountScopes,
    counts: () => ({ helloCount, machineListCalls }),
    setSelf: (next: Scope) => (self = next),
    setMachineId: (machineId: string, state: AccountPeerMachine['state']) => {
      const machine = machines.find((item) => item.machineId === machineId)!
      ;(machine as { state: AccountPeerMachine['state'] }).state = state
    },
  }
}

describe('desktop peer router account projection cache', () => {
  test('reuses unchanged account projections without rebuilding or re-helloing', async () => {
    const f = makeAccountFixture()
    const first = await f.router.execute(listCommand())
    const firstItems = (first as { value: { items: PeerMachine[] } }).value.items
    const accountStart = firstItems.findIndex((item) => item.via === 'account')
    const firstAccount = firstItems.slice(accountStart)
    const before = f.counts()

    const isoSpy = spyOn(Date.prototype, 'toISOString')
    let second: DevReply
    try {
      second = await f.router.execute(listCommand())
    } finally {
      isoSpy.mockRestore()
    }
    const secondItems = (second as { value: { items: PeerMachine[] } }).value.items
    const secondAccountStart = secondItems.findIndex((item) => item.via === 'account')
    const secondAccount = secondItems.slice(secondAccountStart)
    expect(secondAccountStart).toBe(accountStart)
    expect(secondAccount.length).toBe(firstAccount.length)
    expect(secondAccount.length).toBeGreaterThan(100)
    for (let index = 0; index < firstAccount.length; index++) {
      expect(secondAccount[index]).toBe(firstAccount[index])
      expect(secondAccount[index]).toEqual(firstAccount[index])
    }
    expect(f.counts().helloCount).toBe(before.helloCount)
    expect(f.counts().machineListCalls).toBe(before.machineListCalls + 1)
    // Unchanged projection formats no timestamps (it reuses the cached ones).
    expect(isoSpy).toHaveBeenCalledTimes(0)
  })

  test('invalidates on machine, direct-scope, self and revocation changes', async () => {
    const f = makeAccountFixture()
    const list = async () =>
      ((await f.router.execute(listCommand())) as { value: { items: PeerMachine[] } }).value.items

    const initial = await list()
    expect(initial.find((item) => item.machineId === 'account:1')).toMatchObject({
      name: 'Account 1',
      state: 'reachable',
      grant: 'live',
    })

    // In-place name/state change is noticed on the next list.
    ;(f.machines[1] as { name: string }).name = 'Renamed'
    f.setMachineId('account:1', 'offline')
    const renamed = await list()
    expect(renamed.find((item) => item.machineId === 'account:1')).toMatchObject({
      name: 'Renamed',
      state: 'unreachable',
    })

    // A newly online machine is asked hello and listed.
    const hellosBefore = f.counts().helloCount
    f.setMachineId('account:0', 'online')
    const online = await list()
    expect(f.counts().helloCount).toBe(hellosBefore + 1)
    expect(online.find((item) => item.machineId === 'account:0')).toMatchObject({
      state: 'reachable',
      grant: 'live',
    })

    // A direct machine claiming an account machine's scope hides that account entry.
    const hidden = online.find((item) => item.machineId === 'account:2')!
    expect(hidden.scope).toBeDefined()
    f.direct.push(liveMachine(99, hidden.scope!))
    const afterDirect = await list()
    expect(afterDirect.some((item) => item.machineId === 'account:2')).toBe(false)

    // Changing self's node excludes a machine that becomes this computer.
    const target = afterDirect.find((item) => item.via === 'account' && item.scope)!
    f.setSelf(target.scope!)
    const afterSelf = (
      (await f.router.execute(
        buildDevCommand({ operation: 'dev.peer.list', scope: target.scope!, body: {} })
      )) as { value: { items: PeerMachine[] } }
    ).value.items
    expect(afterSelf.some((item) => item.machineId === target.machineId)).toBe(false)

    // A relay revocation recorded by a routed call invalidates the cached projection.
    const f2 = makeAccountFixture()
    const beforeRevoke = await f2.router.execute(listCommand())
    expect(beforeRevoke).toMatchObject({ ok: true })
    const revoked = await f2.router.execute(
      buildDevCommand({
        operation: 'dev.session.list',
        scope: f2.accountScopes[2]!,
        body: {},
      })
    )
    expect(revoked).toMatchObject({ ok: false, error: { code: 'permission_denied' } })
    const afterRevoke = (await f2.router.execute(listCommand())) as {
      value: { items: PeerMachine[] }
    }
    expect(afterRevoke.value.items.find((item) => item.machineId === 'account:2')).toMatchObject({
      grant: 'revoked',
    })
  })
})

describe('desktop peer router terminal write queue bounds', () => {
  test('drains a large typed burst in order without quadratic array shifts or splits', async () => {
    const peerScope = scopeAt(0x7000)
    const writes: string[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const router = createPeerRouter({
      execute: async (command) => {
        if (command.operation === 'dev.peer.list')
          return ok(command, { items: [liveMachine(1, peerScope)], observedAt })
        if (command.operation === 'dev.peer.exec') {
          const body = command.body as { peerOperation: string; body: any }
          if (body.peerOperation === 'peer.terminal.write') {
            if (writes.length === 0) await held
            const text = atob(body.body.data as string)
            writes.push(text)
            return ok(command, { written: text.length })
          }
          return ok(command, { items: [], observedAt })
        }
        return ok(command, { local: true })
      },
      self: () => SELF,
    })
    await router.execute(listCommand())
    const input = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.input',
        scope: peerScope,
        resource: { kind: 'terminal', id: 't1', generation: 2 },
        body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
      })
    )
    if (!input.ok) throw new Error('grant refused')
    const socket = router.streams(undefined).connect(input.value as DevStreamGrant, {
      onFrame: () => {},
      onClose: () => {},
    })
    const shiftSpy = spyOn(Array.prototype, 'shift')
    const spliceSpy = spyOn(Array.prototype, 'splice')
    try {
      const encoder = new TextEncoder()
      let sequence = 0
      const send = (text: string) => {
        const bytes = encoder.encode(text)
        socket.send({ type: 'input', sequence: String(sequence), generation: 2, bytes })
        sequence += bytes.byteLength
      }
      send('a')
      for (let index = 0; index < 498; index++) send('a')
      send('\r')
      for (let index = 0; index < 300; index++) send('b')
      release()
      while (socket.bufferedAmount > 0) await Promise.resolve()
    } finally {
      shiftSpy.mockRestore()
      spliceSpy.mockRestore()
    }
    socket.close(1000, 'done')
    expect(writes).toEqual(['a', 'a'.repeat(498), '\r', 'b'.repeat(300)])
    expect(shiftSpy).not.toHaveBeenCalled()
    expect(spliceSpy).not.toHaveBeenCalled()
  })
})

test('the terminal queue releases confirmed input while the next write is outstanding', async () => {
  const scope = scopeAt(0x7000)
  const shell = shellFixture(() => [liveMachine(1, scope)])
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let reached!: () => void
  const lastWrite = new Promise<void>((resolve) => (reached = resolve))
  const router = createPeerRouter({
    self: () => SELF,
    execute: async (command) => {
      if (command.operation === 'dev.peer.exec' && (command.body as any).body.data === btoa('\r')) {
        reached()
        await held
      }
      return shell.execute(command)
    },
  })
  await router.execute(listCommand())
  const grant = await router.execute(
    buildDevCommand({
      operation: 'dev.terminal.input',
      scope,
      resource: { kind: 'terminal', id: 't1', generation: 2 },
      body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
    })
  )
  if (!grant.ok) throw new Error('grant refused')
  const socket = router.streams(undefined).connect(grant.value as DevStreamGrant, {
    onFrame: () => {},
    onClose: () => {},
  })
  // Observe the actual queue synchronously during enqueue, without relying on GC timing.
  let queue: Array<{ bytes: Uint8Array } | undefined> | undefined
  const pushes = spyOn(Array.prototype, 'push')
  try {
    for (const [i, value] of ['a', 'b', 'c', '\r'].entries()) {
      socket.send({
        type: 'input',
        bytes: Uint8Array.of(value.charCodeAt(0)),
        sequence: String(i),
        generation: 2,
      })
    }
  } finally {
    const enqueue = pushes.mock.calls.findIndex(([frame]) => frame?.type === 'input')
    queue = pushes.mock.contexts[enqueue]
    pushes.mockRestore()
  }
  try {
    await lastWrite
    expect(socket.bufferedAmount).toBe(1)
    expect(queue).toBeDefined()
    expect(queue!.filter((frame) => frame && frame.bytes[0] !== 13)).toHaveLength(0)
  } finally {
    release()
    socket.close(1000, 'done')
  }
})

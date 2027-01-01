// Dev work on a directly paired machine (adea#315), on loopback: `adea serve --listen` on the
// machine opens each sealed request, checks this app's grant there and only then hands it to the
// machine's Dev Runtime (a stub here). The app side seals with the protocol's own helpers.
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { Agent, createServer, get } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RelayDeviceError } from '@adea-ai/api-client/relay-device-fetch'
import { createPeerRoamConnection } from '../../../packages/api-client/src/roam-peer'
import type { RoamCallOp, RoamConnection, RoamWatchOp } from '@adea-ai/types/roam'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  openAuthenticatedRelayResult,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DIRECT_KEYRING_PATH,
  formatDirectPairInvite,
  generateDirectPairCode,
} from '../../../packages/types/src/direct-pair'
import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_RELAY_SCHEMA_VERSION,
  PEER_DEV_IN_FLIGHT_PER_PEER,
  PEER_DEV_MAX_ENVELOPE,
  PEER_DEV_PATH,
  PEER_DEV_REQUEST_PATH,
  type PeerAccess,
  type PeerDevRequest,
} from '../../../packages/types/src/peer-dev'
import { unwrapPeerAnswer } from '../../../packages/types/src/peer-dev-answer'
import type {
  DevCommand,
  DevReply,
  FolderHostId,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { startDirectService } from '../shell/src/cli/direct'
import {
  readApprovedRelaySessions,
  requestDirectPairCode,
  requestRelayRevocation,
  takeDirectPairCode,
  writeApprovedRelaySessions,
} from '../shell/src/cli/state'
import { createDirectListenerHandler } from '../shell/src/pi-device/direct-listener'
import { openDirectMachineSession, pairDirectMachine } from '../shell/src/pi-device/direct-client'
import {
  createDirectDevHandler,
  type PeerDevCaller,
  type PeerDevHost,
} from '../shell/src/pi-device/direct-dev'
import {
  createPersistentReplayStore,
  PERSISTENT_REPLAY_MAX,
  PersistentReplayFullError,
} from '../shell/src/pi-device/persistent-replay'
import { createDirectMachines, type PeerDevAnswer } from '../shell/src/pi-device/direct-machines'
import { controlGrantsPath, createControlGrantStore } from '../shell/src/pi-device/control-grants'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import {
  createPeerDevBridgeClient,
  peerDevBridgePath,
  startPeerDevBridge,
} from '../shell/src/pi-device/peer-dev-bridge'
import { registerPeerRuntime } from '../shell/src/dev-runtime/machines/peer-register'
import { identityOfPath } from '../shell/src/dev-runtime/worktrees/identity'
import { planDirectPlacement } from '../shell/src/dev-runtime/machines/placement-plan'
import { isPeerDevEnvelope } from '../shell/src/pi-device/relay-client'
import { createPeerDevRuntimeHost, peerCommand } from '../shell/src/dev-runtime/peer/peer-host'
import { startDirectPreview } from '../shell/src/dev-runtime/peer/preview-controller'
import { createPlacementObserver } from '../shell/src/dev-runtime/peer/placement-observation'
import { createPeerPreviewStream } from '../shell/src/dev-runtime/peer/preview-stream'
import { createPeerTerminalPump } from '../shell/src/dev-runtime/peer/terminal-pump'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

const loopback = (address: string) => address.startsWith('127.0.0.1:')
const SCOPE_B: Scope = {
  accountId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  runtimeNodeId: '33333333-3333-4333-8333-333333333333',
}
const SCOPE_A: Scope = {
  accountId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  runtimeNodeId: '44444444-4444-4444-8444-444444444444',
}

type Seen = { request: PeerDevRequest; caller: PeerDevCaller }

/** A machine running `adea serve --listen` on loopback whose Dev Runtime is `host`. */
async function machine(fill: number, host?: PeerDevHost, servingAccount = false) {
  const seed = Buffer.alloc(32, fill)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const hostPairing = servingAccount
    ? {
        ...deriveLocalPiDevicePairing(Buffer.alloc(32, 2), identity),
        assertionIssuer: 'https://account.test',
      }
    : pairing
  // Dev requests never reach the Pi host; it only has to be there for the listener to answer.
  let piRequests = 0
  const piHost = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      piRequests += 1
      return Response.json({})
    },
  })
  cleanups.push(() => void piHost.stop(true))
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-peer-dev-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const seen: Seen[] = []
  const grants = createControlGrantStore({ path: controlGrantsPath(dataDir) })
  const log: string[] = []
  const started = startDirectService({
    dataDir,
    scope: 'tailscale',
    grants,
    dialable: loopback,
    host: () => ({
      workspaceId: hostPairing.controlPlaneWorkspaceId,
      hostOrigin: `http://127.0.0.1:${piHost.port}`,
      pairing: hostPairing,
      identity,
      ready: () => true,
      recheck: () => undefined,
    }),
    ...(servingAccount ? { devPairing: { pairing, identity } } : {}),
    log: (line) => log.push(line),
    softwareVersion: '0.158.0',
    peerDev: async (request, caller) => {
      seen.push({ request, caller })
      if (host) return host(request, caller)
      if (request.operation === 'peer.hello')
        return { status: 200, body: { scope: SCOPE_B, label: 'Server B', access: caller.access } }
      return {
        status: 200,
        body: {
          schemaVersion: 1,
          operation: request.operation,
          requestId: crypto.randomUUID(),
          ok: true,
          value: { items: [], observedAt: new Date().toISOString() },
          observedAt: new Date().toISOString(),
        },
      }
    },
    start: (options) => {
      const handler = createDirectListenerHandler(options)
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, srv) => handler(request, srv.requestIP(request)?.address ?? 'unknown'),
      })
      cleanups.push(() => void server.stop(true))
      return {
        hostname: '127.0.0.1',
        port: server.port!,
        advertised: [`127.0.0.1:${server.port}`],
        exposesPublic: false,
        stop: () => void server.stop(true),
      }
    },
    setTimer: () => undefined,
    clearTimer: () => undefined,
  })
  cleanups.push(() => started.stop())
  const code = async (grant?: Parameters<typeof requestDirectPairCode>[2]) => {
    const requestId = requestDirectPairCode(dataDir, Date.now, grant)
    await started.poll()
    const issued = takeDirectPairCode(dataDir, requestId)!
    return { code: issued.code, addresses: issued.routes }
  }
  const pairApp = async (grant?: Parameters<typeof requestDirectPairCode>[2]) => {
    const issued = await code(grant)
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.addresses,
      code: issued.code,
      label: 'Laptop',
    })
    await started.poll()
    return paired
  }
  return { dataDir, seen, grants, started, log, pairApp, piRequests: () => piRequests }
}

const ask = (
  operation: PeerDevRequest['operation'],
  body: Record<string, unknown> = {}
): PeerDevRequest => ({ v: 1, operation, body })

async function refusal(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    if (error instanceof RelayDeviceError) return { status: error.status, code: error.code }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('a dev server on another machine, opened in the browser here', () => {
  async function preview(asked?: () => void) {
    const server = createServer((request, response) => {
      let bytes = 0
      request.on('data', (chunk: Buffer) => (bytes += chunk.length))
      request.on('end', () => response.end(String(bytes)))
    })
    const { promise, resolve } = Promise.withResolvers<void>()
    server.listen(0, '127.0.0.1', resolve)
    await promise
    cleanups.push(() => void server.close())
    const { port } = server.address() as AddressInfo
    const host = createPeerPreviewStream({
      granted: () => true,
      resolve: async () => ({ port, current: () => true }),
    })
    cleanups.push(() => host.detach())
    const opened = await startDirectPreview({
      guestPort: port,
      selection: { runtimeSessionId: 's', worktreeId: 'w', listenerId: 'a'.repeat(64) },
      call: async (request) => {
        asked?.()
        const answer = await host.handle(request, { peerId: 'p', peerLabel: 'p', access: 'full' })
        if (answer.status !== 200) throw new Error(JSON.stringify(answer.body))
        return answer.body
      },
    })
    cleanups.push(() => opened.close())
    return new URL(opened.url)
  }

  test('an upload is not held for an answer after each of its chunks', async () => {
    const url = await preview()
    const body = new Uint8Array(500_000)
    const response = await fetch(`http://127.0.0.1:${url.port}/`, {
      method: 'POST',
      headers: { host: url.host },
      body,
    })
    expect(await response.text()).toBe(String(body.length))
  })

  test('a page of many files loads within the requests a machine takes in a minute', async () => {
    let asked = 0
    const url = await preview(() => {
      asked += 1
      if (asked > 900) throw new Error('RATE_LIMITED')
    })
    const statuses: (number | undefined)[] = []
    // As a browser asks: six at a time, each connection for one file after another.
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const agent = new Agent({ keepAlive: true })
        for (let file = 0; file < 50; file += 1) {
          const { promise, resolve, reject } = Promise.withResolvers<number | undefined>()
          get({ host: '127.0.0.1', port: url.port, agent, headers: { host: url.host } }, (r) =>
            r.resume().on('end', () => resolve(r.statusCode))
          ).on('error', reject)
          statuses.push(await promise)
        }
        agent.destroy()
      })
    )
    expect(statuses).toEqual(Array(300).fill(200))
  })

  test('more requests at once than the machine holds open all get their answer', async () => {
    const url = await preview()
    const statuses = await Promise.all(
      Array.from({ length: 14 }, () => {
        const { promise, resolve, reject } = Promise.withResolvers<number | undefined>()
        get({ host: '127.0.0.1', port: url.port, agent: false, headers: { host: url.host } }, (r) =>
          r.resume().on('end', () => resolve(r.statusCode))
        ).on('error', reject)
        return promise
      })
    )
    expect(statuses).toEqual(Array(14).fill(200))
  })
})

describe('Dev work on a directly paired machine', () => {
  test('a signed-in headless server can pair directly for Dev without exposing its Pi host', async () => {
    const server = await machine(51, undefined, true)
    const paired = await server.pairApp()
    const session = await openDirectMachineSession(paired.record)
    expect((await session.dev(ask('peer.hello'))).body).toMatchObject({
      scope: SCOPE_B,
      access: 'full',
    })
    expect(server.piRequests()).toBe(0)

    const accountFingerprint = 'CLOUD-ONLY-CODE'
    writeApprovedRelaySessions(server.dataDir, [
      {
        fingerprint: accountFingerprint,
        kind: 'session',
        access: 'commands',
        approvedAt: new Date().toISOString(),
      },
    ])
    expect(readApprovedRelaySessions(server.dataDir).map(({ fingerprint }) => fingerprint)).toEqual(
      [accountFingerprint, paired.sessionFingerprint]
    )
    expect(requestRelayRevocation(server.dataDir, paired.sessionFingerprint)).toBe(true)
    await server.started.poll()
    await expect(session.keyring({ refresh: true })).rejects.toThrow()
    expect(readApprovedRelaySessions(server.dataDir)).toEqual([
      expect.objectContaining({ fingerprint: accountFingerprint }),
      expect.objectContaining({
        fingerprint: paired.sessionFingerprint,
        revokedAt: expect.any(String),
      }),
    ])
  })

  test('a full grant answers sealed as the machine and runs work there, named by the grant', async () => {
    const b = await machine(41)
    const paired = await b.pairApp()
    const session = await openDirectMachineSession(paired.record)
    const hello = await session.dev(ask('peer.hello'))
    // Serve holds the pairing, so the machine says it runs Adea Server, at serve's version.
    expect(hello).toMatchObject({
      status: 200,
      body: {
        scope: SCOPE_B,
        label: 'Server B',
        access: 'full',
        install: { kind: 'server', version: '0.158.0' },
      },
    })
    const created = await session.dev(
      ask('dev.session.create', { projectId: 'p', repoId: 'r', worktreeId: 'w' })
    )
    expect(created.status).toBe(200)
    expect(b.seen.map(({ request }) => request.operation)).toEqual([
      'peer.hello',
      'dev.session.create',
    ])
    expect(b.seen[1]!.caller).toMatchObject({ peerLabel: 'Laptop', access: 'full' })
    expect(b.log.join('\n')).toContain('"Laptop" ran dev.session.create here')
  })

  test('Pi Roam answers over the direct route, with no relay, account or other server', async () => {
    let emit: (value: unknown) => void = () => undefined
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      dispatch: () => Promise.reject(new Error('Roam never reaches the Dev Runtime')),
      roam: () => ({
        call: async (op, value) => ({ ok: { op, value } }),
        watch(_op, _value, { event }) {
          emit = event
          event('first')
          return () => undefined
        },
      }),
    })
    cleanups.push(() => host.detach())
    const b = await machine(52, host)
    const session = await openDirectMachineSession((await b.pairApp()).record)
    expect((await session.dev(ask('peer.hello'))).body).toMatchObject({ roam: true })
    const roam = createPeerRoamConnection({
      send: async (request) => ({ kind: 'answered', ...(await session.dev(request)) }),
    }) as unknown as RoamConnection<{
      echo: RoamCallOp & { input: unknown; output: unknown }
      count: RoamWatchOp & { input: unknown; event: string }
    }>
    expect(await roam.call('echo', 'hello')).toEqual({ op: 'echo', value: 'hello' })
    const seen: string[] = []
    const { promise, resolve } = Promise.withResolvers<void>()
    const stop = roam.watch(
      'count',
      {},
      {
        onEvent(event) {
          seen.push(event)
          if (seen.length === 1) emit('second')
          else resolve()
        },
      }
    )
    await promise
    stop()
    expect(seen).toEqual(['first', 'second'])
    // The call is in the machine's log; following events does not fill it.
    expect(b.log.filter((line) => line.includes('peer.roam'))).toHaveLength(1)

    const viewer = await openDirectMachineSession((await b.pairApp({ access: 'view' })).record)
    expect((await viewer.dev(ask('peer.hello'))).body).not.toHaveProperty('roam')
    expect(
      await refusal(viewer.dev(ask('peer.roam', { kind: 'call', id: 'a', op: 'echo' })))
    ).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_VIEW_ONLY',
    })
  })

  test('a view grant lists and reads but cannot start sessions or type', async () => {
    const b = await machine(42)
    const paired = await b.pairApp({ access: 'view', direction: 'it-controls-this' })
    const session = await openDirectMachineSession(paired.record)
    expect((await session.dev(ask('peer.hello'))).body).toMatchObject({ access: 'view' })
    expect((await session.dev(ask('dev.project.list'))).status).toBe(200)
    for (const operation of [
      'dev.session.create',
      'dev.session.launchHarness',
      'dev.git.watch',
      'dev.git.commit',
      'dev.terminal.terminate',
      'dev.sandbox.restart',
      'dev.sandbox.saveFile',
      'dev.sandbox.gitIndex',
      'dev.resources.processes',
      'dev.resources.metrics',
      'dev.resources.ports',
      'peer.preview.open',
      'peer.preview.exchange',
      'peer.preview.close',
      'dev.terminal.create',
      'peer.terminal.write',
      // Remote control (adea#407): answering a prompt, follow-ups and the default launch.
      'dev.session.answerHarnessApproval',
      'dev.session.answerHarnessQuestion',
      'dev.session.followUps',
      'dev.session.launchDefault',
    ] as const)
      expect(await refusal(session.dev(ask(operation)))).toEqual({
        status: 403,
        code: 'CONTROL_GRANT_VIEW_ONLY',
      })
    // What waits on the person is read with view.
    expect((await session.dev(ask('dev.harness.runs'))).status).toBe(200)
    expect(b.seen.map(({ request }) => request.operation)).toEqual([
      'peer.hello',
      'dev.project.list',
      'dev.harness.runs',
    ])
  })

  test('a revoked grant refuses the next answer or follow-up before the Dev Runtime sees it', async () => {
    const b = await machine(61)
    const paired = await b.pairApp()
    const session = await openDirectMachineSession(paired.record)
    expect((await session.dev(ask('dev.harness.runs'))).status).toBe(200)
    const [grant] = b.grants.list()
    b.grants.revoke(grant!.id)
    for (const operation of [
      'dev.session.answerHarnessApproval',
      'dev.session.answerHarnessQuestion',
      'dev.session.followUps',
      'dev.session.launchDefault',
    ] as const)
      expect(await refusal(session.dev(ask(operation)))).toEqual({
        status: 403,
        code: 'CONTROL_GRANT_REVOKED',
      })
    expect(b.seen.map(({ request }) => request.operation)).toEqual(['dev.harness.runs'])
  })

  test('a revoked grant refuses the very next request, before the key is dropped', async () => {
    const b = await machine(43)
    const paired = await b.pairApp()
    const session = await openDirectMachineSession(paired.record)
    expect((await session.dev(ask('peer.hello'))).status).toBe(200)
    const [grant] = b.grants.list()
    b.grants.revoke(grant!.id)
    // No poll: the grant store is read for every request.
    expect(await refusal(session.dev(ask('dev.project.list')))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REVOKED',
    })
    expect(b.seen).toHaveLength(1)
  })

  test('a key with no grant is refused, and so is a request that is not on the list', async () => {
    const b = await machine(44)
    const paired = await b.pairApp()
    writeFileSync(b.grants.path, '{"version":1,"grants":[],"migrated":["*"]}\n')
    const session = await openDirectMachineSession(paired.record)
    const missing = await refusal(session.dev(ask('peer.hello')))
    expect(missing.status).toBe(403)
    expect(b.seen).toHaveLength(0)

    const c = await machine(45)
    const other = await c.pairApp()
    const otherSession = await openDirectMachineSession(other.record)
    for (const body of [
      { v: 1, operation: 'dev.test.unsupported', body: {} },
      { v: 1, operation: 'dev.session.create', body: {}, scope: SCOPE_A },
      { v: 1, operation: 'peer.hello', body: { pad: 'x'.repeat(70 * 1024) } },
    ])
      expect(await refusal(otherSession.dev(body as PeerDevRequest))).toMatchObject({
        status: 400,
        code: 'PEER_DEV_INVALID',
      })
    expect(c.seen).toHaveLength(0)
  })

  test('a route that answers as another machine is never sent a request', async () => {
    const b = await machine(46)
    const c = await machine(47)
    const paired = await b.pairApp()
    await c.pairApp()
    // The record now names only C's address: C's keyring is not signed by B's pinned key.
    const routeOfC = (c.started.routes as readonly string[])[0]!
    const session = await openDirectMachineSession({ ...paired.record, addresses: [routeOfC] })
    await expect(session.dev(ask('peer.hello'))).rejects.toThrow()
    expect(c.seen).toHaveLength(0)
    expect(b.seen).toHaveLength(0)
  })

  test('reconnect learns a new address only after it proves the paired identity', async () => {
    const server = await machine(53)
    const substitute = await machine(54)
    const paired = await server.pairApp()
    const other = await substitute.pairApp()
    const primary = paired.record.addresses[0]!
    const moved = '127.0.0.1:41754'
    const fetchRoute = (async (input, init) => {
      const url = new URL(String(input))
      if (url.host === primary) throw new TypeError('Old address is offline')
      if (url.host === moved) url.host = primary
      return fetch(url, init)
    }) as typeof fetch
    const createStore = () =>
      createDirectMachines({
        path: join(server.dataDir, 'fixture-paired-machines.json'),
        key: () => Buffer.alloc(32, 7),
        pair: async () => paired,
        dialable: loopback,
        fetchImpl: fetchRoute,
      })
    const direct = createStore()
    const original = await direct.pair({
      invite: {
        addresses: [...paired.record.addresses],
        code: 'JKFHH-PZ6VS',
      },
      name: 'server',
    })
    expect(await direct.check(original.id, () => other.record.addresses)).toMatchObject({
      id: original.id,
      state: 'unreachable',
      addresses: [primary],
      connection: { lastError: 'identity' },
    })
    const recovered = await direct.check(original.id, () => [moved, ...other.record.addresses])
    expect(recovered).toMatchObject({
      id: original.id,
      state: 'reachable',
      addresses: [moved, primary],
      connection: { route: { address: moved, current: true } },
    })
    expect(recovered.connection?.lastError).toBeUndefined()
    expect(
      await createStore().peerDev(original.id, { v: 1, operation: 'peer.hello', body: {} })
    ).toMatchObject({ kind: 'answered', status: 200 })
    expect(substitute.seen).toHaveLength(0)
  })

  test('uses another verified route for the next command after an ambiguous write', async () => {
    const host = await machine(49)
    const substitute = await machine(50)
    const paired = await host.pairApp()
    const other = await substitute.pairApp()
    const primary = paired.record.addresses[0]!
    const secondary = '127.0.0.2:4100'
    const posts: string[] = []
    let primaryOffline = false
    let time = Date.now()
    const fetchRoute = (async (input, init) => {
      const url = new URL(String(input))
      const route = url.host
      if (url.pathname === DIRECT_KEYRING_PATH) {
        if (route === primary && primaryOffline) throw new TypeError('Route offline')
        if (route === secondary) {
          await Bun.sleep(25)
          return Response.json({ keyring: paired.keyring })
        }
        return Response.json({ keyring: route === primary ? paired.keyring : other.keyring })
      }
      posts.push(route)
      if (route === secondary) url.host = primary
      const response = await fetch(url, init)
      if (route === primary && !primaryOffline) {
        primaryOffline = true
        await response.body?.cancel()
        throw new TypeError('Reply lost after delivery')
      }
      return response
    }) as typeof fetch
    const session = await openDirectMachineSession(
      { ...paired.record, addresses: [other.record.addresses[0]!, primary, secondary] },
      { fetchImpl: fetchRoute, now: () => new Date(time) }
    )

    await expect(
      session.dev(ask('dev.session.create', { projectId: 'p', repoId: 'r', worktreeId: 'w' }))
    ).rejects.toMatchObject({ code: 'RELAY_OUTCOME_UNKNOWN', resend: undefined })
    expect(posts).toEqual([primary])
    expect(host.seen.map(({ request }) => request.operation)).toEqual(['dev.session.create'])
    expect(session.connection()).toMatchObject({
      route: { address: primary, current: false },
      lastError: 'outcome_unknown',
    })

    expect((await session.dev(ask('peer.hello'))).status).toBe(200)
    expect(posts).toEqual([primary, secondary])
    expect(substitute.seen).toHaveLength(0)
    expect(session.connection()).toMatchObject({
      route: { address: secondary, current: true, roundTripMs: expect.any(Number) },
      lastError: 'outcome_unknown',
    })

    primaryOffline = false
    time += 1_000
    await session.keyring({ refresh: true })
    expect(session.routes()[0]).toBe(primary)
  })
})

describe('sealed Dev requests on the controlled machine (round-2 N3, N4)', () => {
  const WORKSPACE = 'ws'
  async function handlerSetup(fill: number) {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, fill))
    const encryption = await relayEncryptionKeyPairFromPrivateKey(
      identity.relaySecrets.encryptionPrivateKey
    )
    const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const senders = [
      await generateRelaySigningKeyPair('session'),
      await generateRelaySigningKeyPair('session'),
    ]
    const keyring = {
      keyringVersion: 1,
      workspaceId: WORKSPACE,
      revision: 1,
      issuedAt: '2026-12-01T00:00:00.000Z',
      primaryDeviceId: 'dev',
      primarySigningKeyId: signing.keyId,
      entries: [
        {
          senderKeyId: signing.keyId,
          kind: 'device',
          deviceId: 'dev',
          principalId: 'user:1',
          signingPublicKey: signing.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: '2026-12-01T00:00:00.000Z',
        },
        ...senders.map((sender) => ({
          senderKeyId: sender.keyId,
          kind: 'session',
          principalId: 'user:1',
          signingPublicKey: sender.publicKey,
          approvedAt: '2026-12-01T00:00:00.000Z',
        })),
      ],
      signature: 'x',
    } as unknown as AuthorizedSenderKeyring
    const dir = mkdtempSync(join(tmpdir(), 'adea-peer-dev-handler-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const grants = createControlGrantStore({ path: controlGrantsPath(dir) })
    for (const sender of senders)
      grants.grant({
        peerId: `key:${sender.keyId}`,
        peerLabel: 'Laptop',
        workspaceId: WORKSPACE,
        access: 'full',
        direction: 'it-controls-this',
        via: 'direct',
      })
    const seal = async (
      sender: (typeof senders)[number],
      issuedAt: Date,
      lifetimeMs = PEER_DEV_COMMAND_LIFETIME_MS,
      payloadSchemaVersion = 1,
      request: unknown = ask('peer.hello'),
      returnKey?: Awaited<ReturnType<typeof generateRelayEncryptionKeyPair>>
    ) =>
      sealAuthenticatedRelayCommand({
        recipient: { keyId: encryption.keyId, publicKey: encryption.publicKey },
        targetDeviceId: 'dev',
        workspaceId: WORKSPACE,
        commandId: `cmd_${crypto.randomUUID().replaceAll('-', '')}`,
        payloadType: 'device_request',
        payloadSchemaVersion,
        issuedAt: issuedAt.toISOString(),
        expiresAt: new Date(issuedAt.getTime() + lifetimeMs).toISOString(),
        plaintext: new TextEncoder().encode(
          JSON.stringify({
            method: 'POST',
            path: PEER_DEV_REQUEST_PATH,
            body: request,
          })
        ),
        returnKey: returnKey ?? (await generateRelayEncryptionKeyPair()),
        sender: { keyId: sender.keyId, principalId: 'user:1', privateKey: sender.privateKey },
      })
    const handler = (
      options: Readonly<{
        startedAt: Date
        now: () => Date
        replay?: ReturnType<typeof createPersistentReplayStore>
        host?: PeerDevHost
        payloadSchemaVersion?: number
        keyring?: () => Promise<AuthorizedSenderKeyring>
      }>
    ) =>
      createDirectDevHandler({
        keyring: options.keyring ?? (async () => keyring),
        workspaceId: WORKSPACE,
        deviceId: 'dev',
        principalId: 'user:1',
        relaySecrets: identity.relaySecrets,
        grants,
        host: options.host ?? (async () => ({ status: 200, body: { ok: true } })),
        startedAt: options.startedAt,
        now: options.now,
        ...(options.replay ? { replay: options.replay } : {}),
        ...(options.payloadSchemaVersion !== undefined
          ? { payloadSchemaVersion: options.payloadSchemaVersion }
          : {}),
      })
    return { dir, senders, seal, grants, handler, keyring }
  }
  const sealed = async (
    setup: Awaited<ReturnType<typeof handlerSetup>>,
    sender: number,
    issuedAt: Date,
    lifetimeMs?: number
  ) => JSON.stringify(await setup.seal(setup.senders[sender]!, issuedAt, lifetimeMs))

  test('the account relay route takes only envelopes that name the Dev schema version', async () => {
    const setup = await handlerSetup(62)
    const started = new Date('2026-12-02T10:00:00.000Z')
    const at = new Date('2026-12-02T10:00:30.000Z')
    const handler = setup.handler({
      startedAt: started,
      now: () => at,
      payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
    })
    const pi = JSON.stringify(await setup.seal(setup.senders[0]!, at))
    expect(await handler(pi)).toEqual({ status: 400, body: { code: 'PEER_DEV_INVALID' } })
    const dev = JSON.stringify(
      await setup.seal(
        setup.senders[0]!,
        at,
        PEER_DEV_COMMAND_LIFETIME_MS,
        PEER_DEV_RELAY_SCHEMA_VERSION
      )
    )
    expect(isPeerDevEnvelope(dev)).toBe(true)
    expect(isPeerDevEnvelope(pi)).toBe(false)
    expect((await handler(dev)).status).toBe(200)
  })

  test("a key limited to its own person's machines commands no other, whatever grant it holds (adea#503)", async () => {
    const setup = await handlerSetup(63)
    const at = new Date('2026-12-02T10:00:30.000Z')
    const handler = setup.handler({
      startedAt: new Date('2026-12-02T10:00:00.000Z'),
      now: () => at,
    })
    const entries = setup.keyring.entries as unknown as Record<string, unknown>[]
    const run = async (receiver: object, sender: object) => {
      Object.assign(entries[0]!, { scope: undefined, ...receiver })
      Object.assign(entries[1]!, { scope: undefined, ...sender })
      return handler(await sealed(setup, 0, at))
    }
    const refused = { status: 403, body: { code: 'RELAY_SENDER_OTHER_MACHINE' } }
    expect(await run({ principalId: 'user:2' }, { scope: 'own' })).toEqual(refused)
    expect(await run({ principalId: 'user:2', scope: 'own' }, {})).toEqual(refused)
    // Reading history gives no way around it.
    expect(await run({ principalId: 'user:2', scope: 'own' }, { scope: 'content' })).toEqual(
      refused
    )
    expect((await run({ principalId: 'user:1', scope: 'own' }, { scope: 'own' })).status).toBe(200)
  })

  test('refuses envelopes sealed before serve started, too long-lived, or seen before a restart', async () => {
    const setup = await handlerSetup(61)
    const started = new Date('2026-12-02T10:00:00.000Z')
    const at = new Date('2026-12-02T10:00:30.000Z')
    const replayPath = join(setup.dir, 'dev-replay.json')
    const first = setup.handler({
      startedAt: started,
      now: () => at,
      replay: createPersistentReplayStore(replayPath),
    })
    // Sealed before this serve started: it may have run before a restart.
    const before = await sealed(setup, 0, new Date(started.getTime() - 1_000))
    expect(await first(before)).toEqual({
      status: 409,
      body: { code: 'RELAY_ENVELOPE_REPLAYED' },
    })
    // An operate command lives two minutes at most.
    const long = await sealed(setup, 0, at, PEER_DEV_COMMAND_LIFETIME_MS + 1_000)
    expect(await first(long)).toEqual({ status: 400, body: { code: 'PEER_DEV_LIFETIME' } })
    const fresh = await sealed(setup, 0, at)
    expect((await first(fresh)).status).toBe(200)
    expect(await first(fresh)).toEqual({ status: 409, body: { code: 'RELAY_ENVELOPE_REPLAYED' } })
    // After a restart (same start time, so only the file can tell), it is still refused.
    const restarted = setup.handler({
      startedAt: started,
      now: () => at,
      replay: createPersistentReplayStore(replayPath),
    })
    expect(await restarted(fresh)).toEqual({
      status: 409,
      body: { code: 'RELAY_ENVELOPE_REPLAYED' },
    })
    expect(statSync(replayPath).mode & 0o777).toBe(0o600)
  })

  test('a change the app had when something failed may have run; a read is asked again', async () => {
    const setup = await handlerSetup(63)
    const at = new Date()
    const answered = async (operation: string, failing: 'host' | 'keyring') => {
      let had = false
      const handle = setup.handler({
        startedAt: new Date(at.getTime() - 1_000),
        now: () => new Date(),
        keyring: async () => {
          if (had && failing === 'keyring') throw new Error('EIO')
          return setup.keyring
        },
        host: async () => {
          had = true
          if (failing === 'host') throw new Error('the audit log is full')
          return { status: 200, body: { ok: true } }
        },
      })
      const returnKey = await generateRelayEncryptionKeyPair()
      const command = await setup.seal(
        setup.senders[0]!,
        new Date(),
        undefined,
        undefined,
        ask(operation),
        returnKey
      )
      const answer = await handle(JSON.stringify(command))
      expect(had).toBe(true)
      if (failing === 'keyring') return answer
      expect(answer.status).toBe(200)
      const opened = await openAuthenticatedRelayResult({
        envelope: answer.body,
        command,
        keyring: setup.keyring,
        returnPrivateKey: returnKey.privateKey,
        now: new Date(),
      })
      return JSON.parse(new TextDecoder().decode(opened.plaintext)) as typeof answer
    }
    for (const failing of ['host', 'keyring'] as const) {
      expect(await answered('dev.session.create', failing)).toMatchObject({
        status: 502,
        body: { code: 'RELAY_OUTCOME_UNKNOWN' },
      })
      expect((await answered('dev.session.list', failing)).status).toBe(503)
    }
  })

  test('one machine holds at most six requests open, from however many addresses (round-2 N4)', async () => {
    const setup = await handlerSetup(62)
    const at = new Date()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const running: number[] = []
    const handle = setup.handler({
      startedAt: new Date(at.getTime() - 1_000),
      now: () => new Date(),
      host: async () => {
        running.push(1)
        await held
        return { status: 200, body: { ok: true } }
      },
    })
    const open = []
    for (let index = 0; index < PEER_DEV_IN_FLIGHT_PER_PEER; index += 1)
      open.push(handle(await sealed(setup, 0, at)))
    while (running.length < PEER_DEV_IN_FLIGHT_PER_PEER) await Bun.sleep(1)
    const seventh = await sealed(setup, 0, at)
    expect(await handle(seventh)).toEqual({ status: 429, body: { code: 'RATE_LIMITED' } })
    // The refusal used the envelope up: the sender seals a new one, never this one again.
    expect(await handle(seventh)).toEqual({
      status: 409,
      body: { code: 'RELAY_ENVELOPE_REPLAYED' },
    })
    // Another machine has its own share.
    const other = handle(await sealed(setup, 1, at))
    while (running.length < PEER_DEV_IN_FLIGHT_PER_PEER + 1) await Bun.sleep(1)
    release()
    expect((await Promise.all([...open, other])).every((answer) => answer.status === 200)).toBe(
      true
    )
    // Its slots come back once answered.
    expect((await handle(await sealed(setup, 0, at))).status).toBe(200)
  })

  test('the replay file is bounded and says so rather than forgetting early', async () => {
    const setup = await handlerSetup(63)
    const path = join(setup.dir, 'full-replay.json')
    const at = new Date()
    writeFileSync(
      path,
      JSON.stringify({
        v: 1,
        entries: Array.from({ length: PERSISTENT_REPLAY_MAX }, (_, index) => ({
          id: `spk_x\0n${index}\0cmd_${index}`,
          expiresAt: at.getTime() + 60_000,
        })),
      })
    )
    const handle = setup.handler({
      startedAt: new Date(at.getTime() - 1_000),
      now: () => at,
      replay: createPersistentReplayStore(path),
    })
    expect(await handle(await sealed(setup, 0, at))).toEqual({
      status: 503,
      body: { code: 'RELAY_DEVICE_BUSY' },
    })
  })
})

describe('when the replay file cannot be written', () => {
  test('the request is refused as busy, runs nothing, and the same one runs once it can be', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-replay-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'dev-replay.json')
    const reservation = {
      workspaceId: 'ws',
      senderKeyId: 'spk_a',
      nonce: 'n1',
      commandId: 'cmd_1',
      envelopeDigest: 'd',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as unknown as Parameters<ReturnType<typeof createPersistentReplayStore>['reserve']>[0]
    const store = createPersistentReplayStore(path)
    // A folder where the file goes refuses the write, as a full disk does.
    mkdirSync(path)
    await expect(store.reserve(reservation, new Date())).rejects.toBeInstanceOf(
      PersistentReplayFullError
    )
    rmSync(path, { recursive: true })
    expect(await store.reserve(reservation, new Date())).toBe('first')
    expect(await store.reserve(reservation, new Date())).toBe('duplicate')
    expect(await createPersistentReplayStore(path).reserve(reservation, new Date())).toBe(
      'duplicate'
    )
  })
})

describe('the direct listener’s Dev route', () => {
  const handlerWith = (dev: (text: string) => Promise<{ status: number; body: unknown }>) =>
    createDirectListenerHandler({
      pairing: { open: () => false } as never,
      available: () => true,
      keyring: async () => ({}) as never,
      barrier: async () => undefined,
      dev,
    })
  const post = (body: string, headers: Record<string, string> = {}) =>
    new Request(`http://x${PEER_DEV_PATH}`, { method: 'POST', body, headers })

  test('caps the envelope, refuses a web page and limits what one address holds open', async () => {
    const calls: string[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const handler = handlerWith(async (text) => {
      calls.push(text)
      await held
      return { status: 200, body: {} }
    })
    expect((await handler(post('x'.repeat(PEER_DEV_MAX_ENVELOPE + 1)), '10.0.0.2')).status).toBe(
      413
    )
    expect((await handler(post('{}', { origin: 'http://evil.example' }), '10.0.0.2')).status).toBe(
      403
    )
    expect(calls).toHaveLength(0)

    const open = Array.from({ length: 8 }, () => handler(post('{}'), '10.0.0.3'))
    while (calls.length < 8) await Bun.sleep(1)
    const ninth = await handler(post('{}'), '10.0.0.3')
    expect(ninth.status).toBe(429)
    // Another address is not held up by the first one's waits.
    const elsewhere = handler(post('{}'), '10.0.0.4')
    while (calls.length < 9) await Bun.sleep(1)
    release()
    expect((await Promise.all([...open, elsewhere])).map((answer) => answer.status)).toEqual(
      Array(9).fill(200)
    )
  })

  test('limits how many requests an address sends a minute', async () => {
    const handler = handlerWith(async () => ({ status: 200, body: {} }))
    const statuses: number[] = []
    for (let index = 0; index < 901; index += 1)
      statuses.push((await handler(post('{}'), '10.0.0.5')).status)
    expect(statuses.slice(0, 900).every((status) => status === 200)).toBe(true)
    expect(statuses[900]).toBe(429)
  })
})

describe('the loopback bridge from serve to the app', () => {
  const full: PeerDevCaller = { peerId: 'key:a', peerLabel: 'Laptop', access: 'full' }
  const hello: PeerDevRequest = { v: 1, operation: 'peer.hello', body: {} }
  const bridged = () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-peer-bridge-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const seen: string[] = []
    const bridge = startPeerDevBridge({
      serveDataDir: dir,
      host: async (request) => {
        seen.push(request.operation)
        return { status: 200, body: { ok: true } }
      },
    })
    cleanups.push(() => bridge.stop())
    return { dir, seen, bridge }
  }

  test('answers only serve, with its key, and never wider than serve admitted', async () => {
    const { dir, seen, bridge } = bridged()
    // Every byte serve sends, to show the key itself never crosses the socket.
    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    const recording: typeof fetch = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        sent.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: String(init?.body ?? ''),
        })
        return fetch(url, init)
      },
      { preconnect: fetch.preconnect }
    )
    const client = createPeerDevBridgeClient({ serveDataDir: dir, fetchImpl: recording })
    const view: PeerDevCaller = { ...full, access: 'view' }
    const create: PeerDevRequest = { v: 1, operation: 'dev.session.create', body: {} }
    expect(await client(hello, full)).toEqual({ status: 200, body: { ok: true } })
    expect(await client(create, view)).toMatchObject({
      status: 403,
      body: { code: 'CONTROL_GRANT_VIEW_ONLY' },
    })
    const file = JSON.parse(readFileSync(peerDevBridgePath(dir), 'utf8')) as { key: string }
    expect(sent.length).toBe(4)
    expect(JSON.stringify(sent)).not.toContain(file.key)
    // A request without a fresh challenge, or sent again with the same one, is refused.
    const url = `http://127.0.0.1:${bridge.port}/v1/peer-dev`
    const raw = JSON.stringify({ request: hello, caller: full })
    expect((await fetch(url, { method: 'POST', body: raw })).status).toBe(401)
    const replayed = sent.find((request) => request.url === url)!
    expect(
      (await fetch(url, { method: 'POST', body: replayed.body, headers: replayed.headers })).status
    ).toBe(401)
    // A web page is refused outright.
    expect(
      (await fetch(url, { method: 'POST', body: raw, headers: { origin: 'http://evil.example' } }))
        .status
    ).toBe(403)
    expect(seen).toEqual(['peer.hello'])

    bridge.stop()
    expect(await Bun.file(peerDevBridgePath(dir)).exists()).toBe(false)
    expect(await client(hello, full)).toMatchObject({
      status: 503,
      body: { code: 'PEER_DEV_HOST_OFFLINE' },
    })
  })

  test('a change whose answer the app never gave is said to be unconfirmed, not refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-peer-bridge-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ran: string[] = []
    const bridge = startPeerDevBridge({
      serveDataDir: dir,
      // The app takes the request and dies before it answers.
      host: async (request) => {
        ran.push(request.operation)
        bridge.stop()
        return { status: 200, body: { ok: true } }
      },
    })
    const file = readFileSync(peerDevBridgePath(dir), 'utf8')
    const client = createPeerDevBridgeClient({ serveDataDir: dir })
    const create: PeerDevRequest = { v: 1, operation: 'dev.session.create', body: {} }
    const lost = await client(create, full)
    expect(ran).toEqual(['dev.session.create'])
    expect(() =>
      unwrapPeerAnswer({ kind: 'answered', ...lost }, create.operation, 'Studio')
    ).toThrow(expect.objectContaining({ retryable: false }))
    expect(lost).toEqual({ status: 502, body: { code: 'RELAY_OUTCOME_UNKNOWN' } })

    // Nothing was sent to an app that is gone, so that one may simply be tried again.
    writeFileSync(peerDevBridgePath(dir), file)
    expect(await client(create, full)).toMatchObject({ status: 503 })
    expect(ran).toHaveLength(1)
  })

  test('work that takes long on the machine is waited for, and other requests are not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-peer-bridge-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const release = Promise.withResolvers<void>()
    const bridge = startPeerDevBridge({
      serveDataDir: dir,
      host: async () => {
        await release.promise
        return { status: 200, body: { ok: true } }
      },
    })
    cleanups.push(() => bridge.stop())
    // Ten seconds go by at once: only what waits longer is still waiting afterwards.
    const deadlines: { ms: number; controller: AbortController }[] = []
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      deadlines.push({ ms, controller })
      return controller.signal
    })
    try {
      const client = createPeerDevBridgeClient({ serveDataDir: dir })
      const operations = [
        'dev.session.launchHarness',
        'dev.session.wake',
        'dev.worktree.create',
        'dev.git.commit',
        'peer.placement.start',
        'peer.sync.manifest',
        'peer.sync.bundle',
        'peer.sync.apply',
        'dev.session.list',
      ] as const
      const answers = operations.map((operation) => client({ v: 1, operation, body: {} }, full))
      for (const { ms, controller } of deadlines) if (ms <= 10_000) controller.abort()
      expect((await answers.at(-1)!).status).toBe(503)
      release.resolve()
      const statuses = await Promise.all(answers.map(async (answer) => (await answer).status))
      expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 503])
    } finally {
      timeout.mockRestore()
    }
  })

  test('a process holding the port without the key is told nothing (round-2 N1)', async () => {
    const { dir, seen, bridge } = bridged()
    const file = JSON.parse(readFileSync(peerDevBridgePath(dir), 'utf8')) as {
      v: 2
      port: number
      key: string
      pid: number
    }
    // The app died and another local process took a port: the file still names a live pid.
    const heard: string[] = []
    const squatter = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        heard.push(`${new URL(request.url).pathname} ${await request.text()}`)
        return Response.json({ nonce: 'A'.repeat(43), proof: 'forged', status: 200, body: {} })
      },
    })
    cleanups.push(() => void squatter.stop(true))
    writeFileSync(peerDevBridgePath(dir), JSON.stringify({ ...file, port: squatter.port }))
    const client = createPeerDevBridgeClient({ serveDataDir: dir })
    expect(await client(hello, full)).toMatchObject({
      status: 503,
      body: { code: 'PEER_DEV_HOST_OFFLINE' },
    })
    // It saw one challenge nonce, never a request, a caller or the key.
    expect(heard).toHaveLength(1)
    expect(heard[0]).toStartWith('/v1/peer-dev/challenge ')
    expect(heard[0]).not.toContain('peer.hello')
    expect(heard[0]).not.toContain(file.key)

    // A file whose writer is gone is not even dialled.
    writeFileSync(peerDevBridgePath(dir), JSON.stringify(file))
    const dead = createPeerDevBridgeClient({ serveDataDir: dir, alive: () => false })
    expect(await dead(hello, full)).toMatchObject({ status: 503 })

    // An answer changed on the way back is never sealed as this machine.
    const tampering: typeof fetch = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(url, init)
        if (!String(url).endsWith('/v1/peer-dev')) return response
        return new Response(JSON.stringify({ status: 200, body: { ok: 'forged' } }), {
          status: response.status,
          headers: response.headers,
        })
      },
      { preconnect: fetch.preconnect }
    )
    const tampered = createPeerDevBridgeClient({ serveDataDir: dir, fetchImpl: tampering })
    expect(await tampered(hello, full)).toEqual({
      status: 502,
      body: { code: 'PEER_DEV_HOST_OFFLINE' },
    })
    expect(seen).toEqual(['peer.hello'])
    bridge.stop()
  })
})

describe('the machine’s Dev Runtime answering a paired machine', () => {
  const caller: PeerDevCaller = { peerId: 'key:a', peerLabel: 'Laptop', access: 'full' }

  test('port reads dispatch only to the owning session and require its checkout', async () => {
    const seen: DevCommand[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      sessionResourceMode: (id) =>
        id === 'sandbox' ? 'sandbox' : id === 'ssh' ? 'external' : undefined,
      dispatch: async (command) => {
        seen.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: { items: [] },
          observedAt: new Date().toISOString(),
        }
      },
    })
    const request = (body: Record<string, string>): PeerDevRequest => ({
      v: 1,
      operation: 'dev.resources.ports',
      body,
    })
    expect(await host(request({ runtimeSessionId: 'sandbox' }), caller)).toMatchObject({
      body: { ok: false, error: { code: 'identity_mismatch' } },
    })
    expect(
      await host(request({ runtimeSessionId: 'ssh', worktreeId: 'checkout' }), caller)
    ).toMatchObject({
      body: { ok: false, error: { code: 'capability_unavailable' } },
    })
    expect(seen).toHaveLength(0)
    const body = { runtimeSessionId: 'sandbox', worktreeId: 'checkout' }
    expect(await host(request(body), caller)).toMatchObject({ body: { ok: true } })
    expect(seen[0]?.body).toEqual(body)
  })

  test('a prompt or a question is answered by a person, never by Octy', async () => {
    const seen: string[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      dispatch: async (command) => {
        seen.push(command.operation)
        throw new Error('Octy never reaches the Dev Runtime with an answer')
      },
    })
    const octy: PeerDevCaller = { ...caller, peerId: `octy:${SCOPE_B.workspaceId}` }
    for (const operation of [
      'dev.session.answerHarnessApproval',
      'dev.session.answerHarnessQuestion',
    ] as const)
      expect(await host({ v: 1, operation, body: {} }, octy)).toMatchObject({
        body: { ok: false, error: { code: 'unauthorized' } },
      })
    expect(seen).toEqual([])
  })

  test('runs each request in its own scope with fresh ids, never one the peer named', async () => {
    const commands: DevCommand[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      terminals: { peerMaySee: (id) => id === 't', isDevSession: () => true },
      dispatch: async (command) => {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: {},
          observedAt: new Date().toISOString(),
        } as DevReply
      },
    })
    const answer = await host(
      {
        v: 1,
        operation: 'dev.terminal.resize',
        body: { terminalId: 't', expectedGeneration: 1, cols: 80, rows: 24 },
        resource: { kind: 'terminal', id: 't', generation: 1 },
      },
      caller
    )
    expect(answer.status).toBe(200)
    expect(commands[0]).toMatchObject({
      scope: SCOPE_B,
      operation: 'dev.terminal.resize',
      resource: { kind: 'terminal', id: 't', generation: 1 },
    })
    const listed = peerCommand(SCOPE_B, {
      v: 1,
      operation: 'dev.project.list',
      body: {},
      resource: { kind: 'project', id: 'p', generation: 0 },
    })
    // An operation that binds no resource never carries one the peer sent.
    expect(listed.resource).toBeUndefined()
    expect(Date.parse(listed.expiresAt) - Date.parse(listed.issuedAt)).toBe(30_000)
    expect(await host({ v: 1, operation: 'peer.terminal.read', body: {} }, caller)).toMatchObject({
      status: 503,
    })
  })

  test('session review runs for a person with full access, never for Octy or over private checkouts', async () => {
    const seen: DevCommand[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      peerGitCheckoutAllowed: (id) => id !== 'private',
      dispatch: async (command) => {
        seen.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: {},
          observedAt: new Date().toISOString(),
        } as DevReply
      },
    })
    const push = (worktreeId: string): PeerDevRequest => ({
      v: 1,
      operation: 'dev.git.pushPlan',
      body: { worktreeId, ref: 'refs/heads/feat', expectedLocalSha: 'a'.repeat(40) },
      resource: { kind: 'worktree', id: worktreeId, generation: 1 },
    })
    const commit = (worktreeId: string): PeerDevRequest => ({
      v: 1,
      operation: 'dev.git.pushCommit',
      body: { planId: 'plan', planDigest: 'b'.repeat(64) },
      resource: { kind: 'worktree', id: worktreeId, generation: 1 },
    })
    const history: PeerDevRequest = {
      v: 1,
      operation: 'dev.session.history',
      body: { runtimeSessionId: 's', expectedGeneration: 2 },
      resource: { kind: 'runtime_session', id: 's', generation: 2 },
    }
    const octy: PeerDevCaller = { peerId: 'octy:w', peerLabel: 'Octy', access: 'full' }
    for (const request of [push('open'), commit('open'), history])
      expect(await host(request, octy)).toMatchObject({
        body: { ok: false, error: { code: 'unauthorized' } },
      })
    for (const request of [push('private'), commit('private')])
      expect(await host(request, caller)).toMatchObject({
        body: { ok: false, error: { code: 'path_denied' } },
      })
    expect(seen).toHaveLength(0)
    for (const request of [push('open'), commit('open'), history])
      expect(await host(request, caller)).toMatchObject({ body: { ok: true } })
    expect(seen.map((command) => command.operation)).toEqual([
      'dev.git.pushPlan',
      'dev.git.pushCommit',
      'dev.session.history',
    ])
  })

  test('admits a paired guest read only with the generation the controller observed', async () => {
    const commands: DevCommand[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      dispatch: async (command) => {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: {},
          observedAt: new Date().toISOString(),
        }
      },
    })
    const body = {
      runtimeSessionId: 'sandbox-session',
      worktreeId: 'checkout',
      read: 'dev.files.list',
    }
    expect(await host({ v: 1, operation: 'dev.sandbox.guest', body }, caller)).toMatchObject({
      status: 200,
      body: { ok: false, error: { code: 'stale_generation' } },
    })
    expect(commands).toHaveLength(0)
    const pinned = { ...body, expectedGeneration: 6 }
    expect(
      await host({ v: 1, operation: 'dev.sandbox.guest', body: pinned }, caller)
    ).toMatchObject({
      body: { ok: true },
    })
    expect(commands).toHaveLength(1)
    expect(commands[0]!.body).toEqual(pinned)

    const restart = { runtimeSessionId: body.runtimeSessionId }
    expect(
      await host({ v: 1, operation: 'dev.sandbox.restart', body: restart }, caller)
    ).toMatchObject({
      body: { ok: false, error: { code: 'stale_generation' } },
    })
    expect(commands).toHaveLength(1)
    const restartPinned = { ...restart, expectedGeneration: 6 }
    expect(
      await host({ v: 1, operation: 'dev.sandbox.restart', body: restartPinned }, caller)
    ).toMatchObject({
      body: { ok: true },
    })
    expect(commands[1]!.body).toEqual(restartPinned)
  })

  test('harness discovery and installs run in this machine’s scope; bindings stay here', async () => {
    const commands: DevCommand[] = []
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'Server B',
      dispatch: async (command) => {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value:
            command.operation === 'dev.harness.updateCheck'
              ? {
                  scope: SCOPE_B,
                  gitHosting: [{ host: 'github.com', credentialRefId: 'ref-1' }],
                  harnessAccounts: [{ harnessId: 'codex', profileId: 'profile-1' }],
                  version: 3,
                  availableHarnesses: [
                    { harnessId: 'codex', displayName: 'Codex', accountHosts: [], auth: 'ready' },
                  ],
                }
              : { scope: SCOPE_B, harnessId: 'pi', state: 'installing', observedAt: 'now' },
          observedAt: new Date().toISOString(),
        } as DevReply
      },
    })
    const install = await host(
      { v: 1, operation: 'dev.harness.install', body: { harnessId: 'pi' } },
      caller
    )
    expect(install.status).toBe(200)
    expect(commands[0]).toMatchObject({
      scope: SCOPE_B,
      operation: 'dev.harness.install',
      body: { harnessId: 'pi' },
    })
    const checked = await host({ v: 1, operation: 'dev.harness.updateCheck', body: {} }, caller)
    const value = (checked.body as { value: Record<string, unknown> }).value
    expect(value.gitHosting).toEqual([])
    expect(value.harnessAccounts).toEqual([])
    expect(value.availableHarnesses).toHaveLength(1)
  })

  test('terminal reads resume from a sequence, wait for output and cap writes', async () => {
    const written: string[] = []
    let emit!: (bytes: Uint8Array) => void
    let opened = 0
    const pump = createPeerTerminalPump({
      open: async (request) => {
        opened += 1
        emit = request.onData
        return {
          write: async (bytes) => void written.push(Buffer.from(bytes).toString()),
          detach: () => {},
        }
      },
      sleep: async () => emit(new TextEncoder().encode('hello')),
    })
    const first = await pump.read({
      peerId: 'a',
      terminalId: 't',
      generation: 1,
      from: 0n,
      waitMs: 1,
    })
    expect(first).toMatchObject({ sequence: '0', nextSequence: '5' })
    expect(Buffer.from(first.data, 'base64').toString()).toBe('hello')
    emit(new TextEncoder().encode(' world'))
    const second = await pump.read({ peerId: 'a', terminalId: 't', generation: 1, from: 5n })
    expect(Buffer.from(second.data, 'base64').toString()).toBe(' world')
    await pump.write({
      peerId: 'a',
      terminalId: 't',
      generation: 1,
      bytes: new TextEncoder().encode('ls\r'),
    })
    expect(written).toEqual(['ls\r'])
    expect(opened).toBe(1)
    // A new generation starts a new viewer; detaching a peer drops all of its viewers.
    await pump.read({ peerId: 'a', terminalId: 't', generation: 2, from: 0n })
    expect(opened).toBe(2)
    pump.detach('a')
    expect(pump.size()).toBe(0)

    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'B',
      dispatch: async () => {
        throw new Error('unused')
      },
      openViewer: async () => ({ write: async () => undefined, detach: () => {} }),
      terminals: { peerMaySee: () => true, isDevSession: () => true },
    })
    const tooBig = Buffer.alloc(16 * 1024 + 1).toString('base64')
    expect(
      await host(
        {
          v: 1,
          operation: 'peer.terminal.write',
          body: { terminalId: 't', generation: 1, data: tooBig },
        },
        caller
      )
    ).toMatchObject({ status: 413 })
    expect(
      await host(
        {
          v: 1,
          operation: 'peer.terminal.read',
          body: { terminalId: 't', generation: 1, fromSequence: '-1' },
        },
        caller
      )
    ).toMatchObject({ status: 400 })
  })

  test('a machine sees and operates only Dev sessions’ terminals, never this person’s own (round-2 N2)', async () => {
    const commands: DevCommand[] = []
    let opened = 0
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'B',
      // `dev-t` belongs to the Dev session `rs_dev`; `own-shell` is a terminal this machine's
      // person opened for themselves.
      terminals: {
        peerMaySee: (id) => id === 'dev-t',
        isDevSession: (id) => id === 'rs_dev',
      },
      openViewer: async () => {
        opened += 1
        return { write: async () => undefined, detach: () => {} }
      },
      dispatch: async (command) => {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: { items: [{ id: 'dev-t' }, { id: 'own-shell' }] },
          observedAt: new Date().toISOString(),
        } as DevReply
      },
    })
    const run = (
      operation: PeerDevRequest['operation'],
      body: Record<string, unknown>,
      id?: string
    ) =>
      host(
        {
          v: 1,
          operation,
          body,
          ...(id ? { resource: { kind: 'terminal', id, generation: 1 } } : {}),
        },
        caller
      )
    const notFound = { status: 200, body: { ok: false, error: { code: 'not_found' } } }
    // Its output and its keys are out of reach, as if it did not exist.
    for (const operation of ['peer.terminal.read', 'peer.terminal.write'] as const)
      expect(
        await run(operation, {
          terminalId: 'own-shell',
          generation: 1,
          fromSequence: '0',
          data: 'bHM=',
        })
      ).toMatchObject({ status: 404 })
    expect(opened).toBe(0)
    // Listed only as a Dev session's terminals; no list or new terminal in anything else.
    const listed = await run('dev.terminal.list', {})
    expect((listed.body as { value: { items: unknown[] } }).value.items).toEqual([{ id: 'dev-t' }])
    expect(await run('dev.terminal.list', { runtimeSessionId: 'rs_mine' })).toMatchObject(notFound)
    expect(await run('dev.terminal.create', { runtimeSessionId: 'rs_mine' })).toMatchObject(
      notFound
    )
    expect(await run('dev.terminal.create', {})).toMatchObject(notFound)
    // Resized or signalled only when both the body and the resource name a Dev terminal.
    for (const operation of ['dev.terminal.resize', 'dev.terminal.signal'] as const) {
      expect(await run(operation, { terminalId: 'own-shell' }, 'own-shell')).toMatchObject(notFound)
      expect(await run(operation, { terminalId: 'dev-t' }, 'own-shell')).toMatchObject(notFound)
    }
    expect(commands.map((command) => command.operation)).toEqual(['dev.terminal.list'])
    // A Dev session's terminal works as before.
    expect(
      await run('peer.terminal.read', { terminalId: 'dev-t', generation: 1, fromSequence: '0' })
    ).toMatchObject({ status: 200 })
    expect(await run('dev.terminal.create', { runtimeSessionId: 'rs_dev' })).toMatchObject({
      status: 200,
      body: { ok: true },
    })
    expect(opened).toBe(1)
    host.detach()
  })

  test('a machine reaches an SSH machine of this one only with a grant naming it (adea#313)', async () => {
    const commands: DevCommand[] = []
    // `rs_ssh` and project `p_ssh` are on the SSH machine `build`; `rs_local` is on this machine;
    // project `p_both` has a folder on each.
    const hosts: Record<string, FolderHostId[]> = {
      'session:rs_ssh': ['ssh:build'],
      'session:rs_local': ['local'],
      'terminal:ssh-t': ['ssh:build'],
      'project:p_ssh': ['ssh:build'],
      'project:p_local': ['local'],
      'project:p_both': ['local', 'ssh:build'],
    }
    const grants = new Map<string, PeerAccess>([['key:view-there', 'view']])
    const items: Record<string, unknown[]> = {
      'dev.session.list': [{ id: 'rs_ssh' }, { id: 'rs_local' }],
      'dev.project.list': [{ id: 'p_ssh' }, { id: 'p_local' }, { id: 'p_both' }],
      'dev.terminal.list': [{ id: 'ssh-t', runtimeSessionId: 'rs_ssh' }],
      'dev.project.folderList': [
        { id: 'f1', hostId: 'ssh:build' },
        { id: 'f2', hostId: 'local' },
      ],
    }
    let opened = 0
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'B',
      terminals: { peerMaySee: () => true, isDevSession: () => true },
      openViewer: async () => {
        opened += 1
        return { write: async () => undefined, detach: () => {} }
      },
      reach: {
        hostsOf: (refs) => refs.flatMap((ref) => hosts[`${ref.kind}:${ref.id}`] ?? []),
        access: async (peerId, hostId) => (hostId === 'ssh:build' ? grants.get(peerId) : undefined),
        name: () => 'Build box',
      },
      dispatch: async (command) => {
        commands.push(command)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: { items: items[command.operation] ?? [] },
          observedAt: new Date().toISOString(),
        } as DevReply
      },
    })
    const as = (peerId: string, access: PeerAccess = 'full'): PeerDevCaller => ({
      peerId,
      peerLabel: 'Laptop',
      access,
    })
    const run = (
      who: PeerDevCaller,
      operation: PeerDevRequest['operation'],
      body: Record<string, unknown>,
      resource?: PeerDevRequest['resource']
    ) => host({ v: 1, operation, body, ...(resource ? { resource } : {}) }, who)
    const refused = {
      status: 200,
      body: {
        ok: false,
        error: { code: 'unauthorized', message: 'No access to Build box from this machine.' },
      },
    }
    const session = (id: string) => ({ kind: 'runtime_session', id, generation: 1 })
    const none = as('key:none')
    // Full control here, no grant there: nothing on the SSH machine runs or reads.
    expect(
      await run(none, 'dev.session.get', { runtimeSessionId: 'rs_ssh' }, session('rs_ssh'))
    ).toMatchObject(refused)
    expect(await run(none, 'dev.project.get', { projectId: 'p_both' })).toMatchObject(refused)
    expect(
      await run(none, 'dev.terminal.create', { runtimeSessionId: 'rs_ssh', worktreeId: 'w' })
    ).toMatchObject(refused)
    expect(
      await run(none, 'peer.terminal.read', {
        terminalId: 'ssh-t',
        generation: 1,
        fromSequence: '0',
      })
    ).toMatchObject({ status: 403, body: { code: 'unauthorized' } })
    expect(opened).toBe(0)
    expect(commands).toEqual([])
    // This machine's own work is untouched; a session in a mixed project needs only its own machine.
    expect(
      await run(none, 'dev.session.get', { runtimeSessionId: 'rs_local' }, session('rs_local'))
    ).toMatchObject({ status: 200, body: { ok: true } })
    expect(
      await run(none, 'dev.session.create', { projectId: 'p_both', repoId: 'r', worktreeId: 'w' })
    ).toMatchObject({ status: 200, body: { ok: true } })
    // Lists leave out what is there.
    const listed = async (who: PeerDevCaller, operation: PeerDevRequest['operation']) =>
      (
        (await run(who, operation, {})).body as { value: { items: { id: string }[] } }
      ).value.items.map((item) => item.id)
    expect(await listed(none, 'dev.session.list')).toEqual(['rs_local'])
    expect(await listed(none, 'dev.project.list')).toEqual(['p_local'])
    const projectPage = async (body: Record<string, unknown>) =>
      ((await run(none, 'dev.project.list', body)).body as { value: unknown }).value
    expect(await projectPage({ limit: 1 })).toEqual({
      items: [{ id: 'p_local' }],
      observedAt: undefined,
    })
    hosts['project:p_z'] = ['local']
    items['dev.project.list']!.push({ id: 'p_z' })
    expect(await projectPage({ limit: 1 })).toEqual({
      items: [{ id: 'p_local' }],
      nextCursor: 'p_local',
      observedAt: undefined,
    })
    expect(await projectPage({ limit: 1, cursor: 'p_local' })).toEqual({
      items: [{ id: 'p_z' }],
      observedAt: undefined,
    })
    items['dev.project.list']!.pop()
    const beforeInvalid = commands.length
    expect(await run(none, 'dev.project.list', { limit: 0 })).toMatchObject({
      body: { ok: false, error: { code: 'invalid_state' } },
    })
    expect(await run(none, 'dev.project.list', { cursor: 42 })).toMatchObject({
      body: { ok: false, error: { code: 'invalid_state' } },
    })
    expect(commands).toHaveLength(beforeInvalid)
    expect(await listed(none, 'dev.terminal.list')).toEqual([])
    expect(await listed(none, 'dev.project.folderList')).toEqual(['f2'])
    // A view grant there reads but never runs work there.
    const viewer = as('key:view-there')
    expect(await listed(viewer, 'dev.session.list')).toEqual(['rs_ssh', 'rs_local'])
    expect(
      await run(viewer, 'dev.session.get', { runtimeSessionId: 'rs_ssh' }, session('rs_ssh'))
    ).toMatchObject({ status: 200, body: { ok: true } })
    expect(
      await run(viewer, 'dev.session.rename', { runtimeSessionId: 'rs_ssh' }, session('rs_ssh'))
    ).toMatchObject(refused)
    expect(
      await run(viewer, 'peer.terminal.write', {
        terminalId: 'ssh-t',
        generation: 1,
        data: 'bHM=',
      })
    ).toMatchObject({ status: 403 })
    // A full grant there is narrowed by a view grant here.
    grants.set('key:full-there', 'full')
    expect(
      await run(
        as('key:full-there', 'view'),
        'dev.session.launchDefault',
        { runtimeSessionId: 'rs_ssh' },
        session('rs_ssh')
      )
    ).toMatchObject(refused)
    expect(
      await run(
        as('key:full-there'),
        'dev.session.launchDefault',
        { runtimeSessionId: 'rs_ssh' },
        session('rs_ssh')
      )
    ).toMatchObject({ status: 200, body: { ok: true } })
    host.detach()
    // A machine that cannot be read never passes.
    const blind = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'B',
      reach: {
        hostsOf: () => {
          throw new Error('corrupt')
        },
        access: async () => 'full',
      },
      dispatch: async (command) =>
        ({
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: { items: [{ id: 'rs_ssh' }] },
          observedAt: new Date().toISOString(),
        }) as DevReply,
    })
    const full = as('key:full-there')
    expect(
      await blind(
        { v: 1, operation: 'dev.session.get', body: { runtimeSessionId: 'rs_ssh' } },
        full
      )
    ).toMatchObject({ status: 200, body: { ok: false, error: { code: 'unavailable' } } })
    expect(await blind({ v: 1, operation: 'dev.session.list', body: {} }, full)).toMatchObject({
      body: { ok: true, value: { items: [] } },
    })
  })

  test('a machine whose grant ends loses its viewers and their buffered output at once (round-2 N8)', async () => {
    const live = new Set(['key:a'])
    let emit!: (bytes: Uint8Array) => void
    let detached = 0
    const host = createPeerDevRuntimeHost({
      scope: SCOPE_B,
      label: () => 'B',
      dispatch: async () => {
        throw new Error('unused')
      },
      terminals: { peerMaySee: () => true, isDevSession: () => true },
      openViewer: async (request) => {
        emit = request.onData
        return { write: async () => undefined, detach: () => void (detached += 1) }
      },
      granted: (peerId) => live.has(peerId),
      grantCheckMs: 60_000,
    })
    const read = (fromSequence: string, waitMs = 0) =>
      host(
        {
          v: 1,
          operation: 'peer.terminal.read',
          body: { terminalId: 't', generation: 1, fromSequence, waitMs },
        },
        caller
      )
    expect(await read('0')).toMatchObject({ status: 200, body: { data: '' } })
    // Output the machine has not read yet, and a read waiting for more.
    emit(new TextEncoder().encode('secret'))
    const waiting = read('6', 1_500)
    await Bun.sleep(10)
    live.delete('key:a')
    host.checkGrants()
    await Bun.sleep(0)
    expect(detached).toBe(1)
    // The waiting read ends with nothing, and the held output is gone.
    expect((await waiting).body).toMatchObject({ data: '', closed: 'lost' })
    host.detach()
  })

  test('the pump drops a peer’s buffered output when it is detached (round-2 N8)', async () => {
    let emit!: (bytes: Uint8Array) => void
    let opened = 0
    const pump = createPeerTerminalPump({
      open: async (request) => {
        opened += 1
        emit = request.onData
        return { write: async () => undefined, detach: () => {} }
      },
    })
    await pump.read({ peerId: 'a', terminalId: 't', generation: 1, from: 0n })
    emit(new TextEncoder().encode('secret'))
    const waiting = pump.read({
      peerId: 'a',
      terminalId: 't',
      generation: 1,
      from: 6n,
      waitMs: 1_500,
    })
    await Bun.sleep(10)
    expect(pump.peerIds()).toEqual(['a'])
    pump.detach('a')
    expect(await waiting).toMatchObject({ data: '', closed: 'lost' })
    expect(pump.size()).toBe(0)
    // Back with a grant, it starts over: nothing from before is kept for it.
    const again = await pump.read({ peerId: 'a', terminalId: 't', generation: 1, from: 0n })
    expect(opened).toBe(2)
    expect(Buffer.from(again.data, 'base64').toString()).not.toContain('secret')
  })

  test('repaints an evicted cursor even when the output burst arrives during a read', async () => {
    const encode = (text: string) => new TextEncoder().encode(text)
    let emit: (bytes: Uint8Array) => void = () => {}
    let attached = 0
    const pump = createPeerTerminalPump({
      open: async ({ onData }) => {
        emit = onData
        if (++attached === 2) {
          onData(encode('screen '))
          onData(encode('repaint'))
        }
        return { write: async () => undefined, detach: () => {} }
      },
    })
    const terminal = { peerId: 'a', terminalId: 't', generation: 1 }
    const waiting = pump.read({ ...terminal, from: 0n, waitMs: 1_500 })
    emit(new Uint8Array(1024 * 1024).fill(120))
    emit(encode('burst tail'))
    const repainted = await waiting

    expect(attached).toBe(2)
    expect(repainted.sequence).toBe('0')
    expect(repainted.nextSequence).toBe('14')
    expect(Buffer.from(repainted.data, 'base64').toString()).toBe('screen repaint')
    const middle = await pump.read({ ...terminal, from: 4n })
    expect(Buffer.from(middle.data, 'base64').toString()).toBe('en repaint')
  })

  test('a single oversized output emission cannot keep bytes outside the replay window', async () => {
    let emit: (bytes: Uint8Array) => void = () => {}
    let attached = 0
    const pump = createPeerTerminalPump({
      open: async ({ onData }) => {
        emit = onData
        if (++attached === 2) onData(new TextEncoder().encode('repaint'))
        return { write: async () => undefined, detach: () => {} }
      },
    })
    const request = { peerId: 'a', terminalId: 't', generation: 1, from: 0n }
    await pump.read(request)
    emit(new Uint8Array(2 * 1024 * 1024))
    const result = await pump.read(request)
    expect(attached).toBe(2)
    expect(Buffer.from(result.data, 'base64').toString()).toBe('repaint')
  })

  test('two windows of one machine showing one terminal each keep their own output', async () => {
    const encode = (text: string) => new TextEncoder().encode(text)
    const viewers: ((bytes: Uint8Array) => void)[] = []
    const pump = createPeerTerminalPump({
      open: async ({ onData }) => {
        viewers.push(onData)
        onData(encode('screen'))
        return { write: async () => undefined, detach: () => {} }
      },
    })
    // The program's output reaches every viewer Core has.
    const print = (bytes: Uint8Array) => viewers.forEach((onData) => onData(bytes))
    const window = () => {
      let from = 0n
      return async () => {
        const chunk = await pump.read({ peerId: 'a', terminalId: 't', generation: 1, from })
        from = BigInt(chunk.nextSequence)
        return chunk.closed ?? Buffer.from(chunk.data, 'base64').toString()
      }
    }
    const first = window()
    expect(await first()).toBe('screen')
    // More than the machine keeps, so a second window cannot start from the first one's output.
    for (let block = 0; block < 20; block += 1) {
      print(new Uint8Array(64 * 1024).fill(120))
      await first()
    }
    const second = window()
    expect(await second()).toBe('screen')
    for (const text of ['one', 'two', 'three']) {
      print(encode(text))
      expect([await first(), await second()]).toEqual([text, text])
    }
    expect(viewers).toHaveLength(2)
  })

  test('a rejected terminal input attachment releases its viewer slot', async () => {
    const failure = new Error('terminal exited during attach')
    const pump = createPeerTerminalPump({
      open: async () => {
        throw failure
      },
    })
    try {
      await expect(
        pump.write({ peerId: 'a', terminalId: 't', generation: 1, bytes: new Uint8Array([42]) })
      ).rejects.toBe(failure)
      expect(pump.size()).toBe(0)
      expect(pump.peerIds()).toEqual([])
    } finally {
      pump.detach()
    }
  })

  test('failed terminal input attachments cannot exhaust the peer viewer cap', async () => {
    const failure = new Error('terminal exited during attach')
    let written = 0
    const pump = createPeerTerminalPump({
      now: () => 1000,
      open: async ({ terminalId }) => {
        if (terminalId !== 'live') throw failure
        return { write: async () => void (written += 1), detach: () => undefined }
      },
    })
    const write = (terminalId: string) =>
      pump.write({ peerId: 'a', terminalId, generation: 1, bytes: new Uint8Array([42]) })
    try {
      for (let index = 0; index < 8; index += 1)
        await expect(write(`missing-${index}`)).rejects.toBe(failure)
      await write('live')
      expect(written).toBe(1)
      expect(pump.size()).toBe(1)
    } finally {
      pump.detach()
    }
  })

  test('input waiting on a viewer cannot write after its peer is detached', async () => {
    const ready = Promise.withResolvers<void>()
    let written = 0
    let detached = 0
    const pump = createPeerTerminalPump({
      open: async () => {
        await ready.promise
        return {
          write: async () => void (written += 1),
          detach: () => void (detached += 1),
        }
      },
    })
    const input = pump.write({
      peerId: 'a',
      terminalId: 't',
      generation: 1,
      bytes: new Uint8Array([42]),
    })
    pump.detach('a')
    ready.resolve()
    await expect(input).rejects.toMatchObject({ code: 'invalid_state' })
    expect(written).toBe(0)
    expect(detached).toBe(1)
  })

  test('keys typed while a read replaces the opening viewer still reach the terminal, once', async () => {
    const opened: Array<PromiseWithResolvers<void>> = []
    const written: number[] = []
    const pump = createPeerTerminalPump({
      open: async () => {
        const index = opened.push(Promise.withResolvers<void>()) - 1
        await opened[index]!.promise
        return { write: async () => void written.push(index), detach: () => undefined }
      },
      sleep: async () => undefined,
    })
    const at = { peerId: 'a', terminalId: 't', generation: 1 }
    // The machine's app started again: the first key and the reader's next poll arrive together.
    const input = pump.write({ ...at, bytes: new Uint8Array([42]) })
    const read = pump.read({ ...at, from: 5_000n, waitMs: 0 })
    for (const viewer of opened) viewer.resolve()
    await input
    await read
    expect(written).toHaveLength(1)
    // Not when the machine's grant ended meanwhile: nothing takes the viewer's place then.
    const late = pump.write({
      peerId: 'b',
      terminalId: 't',
      generation: 1,
      bytes: new Uint8Array(),
    })
    const replaced = pump.read({ peerId: 'b', terminalId: 't', generation: 1, from: 9n, waitMs: 0 })
    pump.detach('b')
    for (const viewer of opened) viewer.resolve()
    await expect(late).rejects.toMatchObject({ code: 'invalid_state' })
    expect(await replaced).toMatchObject({ data: '', closed: 'lost' })
    expect(written).toHaveLength(1)
  })

  test('a viewer nobody read for a minute is detached with no other terminal opened', async () => {
    const detached = Promise.withResolvers<void>()
    jest.useFakeTimers()
    try {
      const pump = createPeerTerminalPump({
        open: async () => ({ write: async () => undefined, detach: () => detached.resolve() }),
      })
      const read = () => pump.read({ peerId: 'a', terminalId: 't', generation: 1, from: 0n })
      await read()
      jest.advanceTimersByTime(40_000)
      await read()
      jest.advanceTimersByTime(40_000)
      expect(pump.size()).toBe(1)
      jest.advanceTimersByTime(21_000)
      expect(pump.size()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
    await detached.promise
  })

  test('caps the viewers one machine may hold', async () => {
    const pump = createPeerTerminalPump({
      open: async () => ({ write: async () => undefined, detach: () => {} }),
    })
    for (let index = 0; index < 8; index += 1)
      await pump.read({ peerId: 'a', terminalId: `t${index}`, generation: 1, from: 0n })
    await expect(
      pump.read({ peerId: 'a', terminalId: 't9', generation: 1, from: 0n })
    ).rejects.toMatchObject({ code: 'busy' })
    // Another machine has its own share.
    await pump.read({ peerId: 'b', terminalId: 't0', generation: 1, from: 0n })
  })

  test('going through more terminals than it may hold lets go of the oldest one', async () => {
    let clock = 0
    const detached: string[] = []
    const pump = createPeerTerminalPump({
      now: () => clock,
      open: async ({ terminalId }) => ({
        write: async () => undefined,
        detach: () => void detached.push(terminalId),
      }),
    })
    const read = (terminalId: string) =>
      pump.read({ peerId: 'a', terminalId, generation: 1, from: 0n })
    for (let index = 0; index < 8; index += 1) {
      await read(`t${index}`)
      clock += 2_000
    }
    // The first one is still on screen: its pane keeps reading.
    await read('t0')
    await read('t8')
    expect(pump.size()).toBe(8)
    await Bun.sleep(0)
    expect(detached).toEqual(['t1'])
  })
})

describe('this app’s view of the machines it controls', () => {
  test('machines whose clocks differ from this one can be chosen for a session', async () => {
    const clocks: Record<string, number> = { ahead: 60_000, behind: -60_000 }
    const { visible, proof } = await planDirectPlacement(
      {
        referenceMachineId: 'ahead',
        mode: 'local',
        targets: ['ahead', 'behind'].map((machineId) => ({
          machineId,
          worktreeId: 'checkout',
          preference: 'normal' as const,
        })),
      },
      async ({ machineId }) => ({
        observedAt: new Date(Date.now() + clocks[machineId]!).toISOString(),
        checkout: { id: 'checkout', generation: 1, fingerprint: 'a'.repeat(64) },
        platform: 'linux',
        arch: 'x64',
        modes: ['local'],
        readyHarnesses: [],
        activity: { active: 0, preparing: 0 },
        pressure: { cpu: 1, memory: 1, disk: 1 },
      })
    )
    expect(visible.excluded).toEqual([])
    expect(visible.ranked).toHaveLength(2)
    expect(proof).toBeDefined()
  })

  test('a checkout says it is not clean however many files changed, and a stash is no change', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-placement-')))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(
        ['git', '-c', 'user.name=Adea Tests', '-c', 'user.email=adea@example.com', ...args],
        { cwd: root }
      )
      expect(run.stderr.toString() + run.exitCode).toEndWith('0')
    }
    git('init', '--quiet', '--initial-branch=main')
    git('remote', 'add', 'origin', 'https://github.com/adea-ai/adea.git')
    git('config', 'status.showStash', 'true')
    writeFileSync(join(root, 'file'), 'one')
    git('add', '.')
    git('commit', '--quiet', '--message', 'one')
    writeFileSync(join(root, 'file'), 'two')
    git('stash', '--quiet')
    const observe = createPlacementObserver({
      checkout: () => ({
        canonicalRoot: root,
        rootIdentity: identityOfPath(root),
        gitCommonDirIdentity: identityOfPath(join(root, '.git')),
        version: 1,
        generation: 1,
      }),
      modes: async () => ['local'],
      readyHarnesses: () => [],
      activity: () => ({ active: 0, preparing: 0 }),
    })
    expect(await observe('checkout', () => true)).toMatchObject({ status: 200 })
    for (let index = 0; index < 400; index++)
      writeFileSync(join(root, `a-new-file-with-quite-a-long-name-${index}`), '')
    expect(await observe('checkout', () => true)).toEqual({
      status: 409,
      body: { code: 'checkout_not_equivalent' },
    })
  })

  test('previews whose window is gone make room for a new one', async () => {
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const ids = {
      machineId: '00000000-0000-4000-8000-0000000000d1',
      runtimeSessionId: '00000000-0000-4000-8000-0000000000d2',
      worktreeId: '00000000-0000-4000-8000-0000000000d3',
      listenerId: 'd4'.repeat(32),
    }
    const port = {
      id: ids.listenerId,
      runtimeSessionId: ids.runtimeSessionId,
      scope: SCOPE_B,
      owner: 'adea',
      state: 'observed',
      protocol: 'tcp',
      port: 5173,
    }
    const runtime = registerPeerRuntime({
      authority: {
        registerCommandProvider: (operation, handler) =>
          void providers.set(operation, handler as (command: DevCommand) => Promise<unknown>),
      },
      scope: SCOPE_A,
      direct: {
        list: () => [{ id: ids.machineId, name: 'server' }] as never,
        peerDev: async (_id, request) => ({
          kind: 'answered',
          status: 200,
          body:
            request.operation === 'peer.hello'
              ? { scope: SCOPE_B, label: 'server', access: 'full' }
              : { ok: true, value: { items: [port] } },
        }),
      },
    })
    cleanups.push(() => runtime.dispose())
    const open = () =>
      providers.get('dev.peer.previewOpen')!({ scope: SCOPE_A, body: ids } as unknown as DevCommand)
    for (let index = 0; index < 4; index += 1) await open()
    // Just opened, their pages may still be on the way.
    await expect(open()).rejects.toMatchObject({ code: 'limit_exceeded' })
    const later = Date.now() + 61_000
    const clock = spyOn(Date, 'now').mockImplementation(() => later)
    try {
      await expect(open()).resolves.toMatchObject({ url: expect.any(String) })
    } finally {
      clock.mockRestore()
    }
  })

  test('terminal output polls leave a slot for keystrokes on the same machine', async () => {
    const held = Promise.withResolvers<void>()
    const saturated = Promise.withResolvers<void>()
    let reads = 0
    const server = await machine(52, async ({ operation, body }) => {
      if (operation === 'peer.terminal.read') {
        if (body.terminalId === 'interactive-terminal') return { status: 200, body }
        if (++reads === PEER_DEV_IN_FLIGHT_PER_PEER - 1) saturated.resolve()
        await held.promise
      }
      return { status: 200, body: {} }
    })
    const paired = await server.pairApp()
    const direct = createDirectMachines({
      path: join(server.dataDir, 'fixture-paired-machines.json'),
      key: () => Buffer.alloc(32, 7),
      pair: async () => paired,
      dialable: loopback,
    })
    const { id } = await direct.pair({
      invite: {
        addresses: [...paired.record.addresses],
        code: generateDirectPairCode((length) => new Uint8Array(length)),
      },
      name: 'server',
    })
    const polls = Array.from({ length: PEER_DEV_IN_FLIGHT_PER_PEER }, (_, index) =>
      direct.peerDev(id, {
        v: 1,
        operation: 'peer.terminal.read',
        body: { terminalId: `term-${index}`, generation: 1, fromSequence: '0', waitMs: 1_500 },
      })
    )
    try {
      await saturated.promise
      const typed = Promise.withResolvers<PeerDevAnswer | 'timed_out'>()
      const timer = setTimeout(() => typed.resolve('timed_out'), 1_000)
      try {
        void direct
          .peerDev(id, {
            v: 1,
            operation: 'peer.terminal.write',
            body: { terminalId: 'interactive-terminal', generation: 1, data: 'YQ' },
          })
          .then(typed.resolve, typed.reject)
        expect(await typed.promise).toMatchObject({ kind: 'answered', status: 200 })
        const echo = Promise.withResolvers<PeerDevAnswer | 'timed_out'>()
        const echoTimer = setTimeout(() => echo.resolve('timed_out'), 1_000)
        try {
          void direct
            .peerDev(id, {
              v: 1,
              operation: 'peer.terminal.read',
              body: {
                terminalId: 'interactive-terminal',
                generation: 1,
                fromSequence: '0',
                waitMs: 1_500,
              },
            })
            .then(echo.resolve, echo.reject)
          expect(await echo.promise).toMatchObject({
            kind: 'answered',
            body: { waitMs: 30 },
          })
        } finally {
          clearTimeout(echoTimer)
        }
        expect(reads).toBe(PEER_DEV_IN_FLIGHT_PER_PEER - 1)
      } finally {
        clearTimeout(timer)
      }
    } finally {
      held.resolve()
      await Promise.all(polls)
    }
  })

  test('drops cached Dev availability when a reachable Direct host has no Dev endpoint', async () => {
    const host = await machine(51, async (request, caller) =>
      request.operation === 'peer.hello'
        ? { status: 200, body: { scope: SCOPE_B, label: 'server', access: caller.access } }
        : { status: 404, body: { code: 'not_found' } }
    )
    const paired = await host.pairApp()
    let devEnabled = true
    const direct = createDirectMachines({
      path: join(host.dataDir, 'fixture-paired-machines.json'),
      key: () => Buffer.alloc(32, 7),
      pair: async () => paired,
      dialable: loopback,
      fetchImpl: (async (input, init) => {
        if (!devEnabled && new URL(String(input)).pathname === PEER_DEV_PATH)
          return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
        return fetch(input, init)
      }) as typeof fetch,
    })
    const pairedHost = await direct.pair({
      invite: { addresses: paired.record.addresses, code: 'JKFHH-PZ6VS' },
      name: 'server',
    })
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const runtime = registerPeerRuntime({
      authority: {
        registerCommandProvider: (operation, handler) =>
          void providers.set(operation, handler as (command: DevCommand) => Promise<unknown>),
      },
      scope: SCOPE_A,
      direct,
    })
    cleanups.push(() => runtime.dispose())
    const run = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope: SCOPE_A, body } as DevCommand)
    await expect(run('dev.peer.list', {})).resolves.toMatchObject({
      items: [{ machineId: pairedHost.id, grant: 'live', scope: SCOPE_B }],
    })
    await expect(run('dev.peer.projects', { machineId: pairedHost.id })).rejects.toMatchObject({
      code: 'not_found',
    })

    devEnabled = false
    await expect(run('dev.peer.projects', { machineId: pairedHost.id })).rejects.toMatchObject({
      code: 'capability_unavailable',
      retryable: false,
      message: 'Enable Dev Runtime on server or update ADEA there.',
    })
    const { items } = (await run('dev.peer.list', { refresh: true })) as {
      items: Array<Record<string, unknown>>
    }
    expect(items[0]).toMatchObject({ machineId: pairedHost.id, grant: 'unknown' })
    expect(items[0]?.scope).toBeUndefined()
    expect(await direct.check(pairedHost.id)).toMatchObject({ state: 'reachable' })
    expect(host.seen.map(({ request }) => request.operation)).toEqual([
      'peer.hello',
      'dev.project.list',
    ])

    devEnabled = true
    await expect(run('dev.peer.list', { refresh: true })).resolves.toMatchObject({
      items: [{ machineId: pairedHost.id, grant: 'live', scope: SCOPE_B }],
    })
  })

  test('lists a machine by the scope it answered with, refuses one that claims this one’s', async () => {
    const b = await machine(48)
    const c = await machine(49, async (request, caller) =>
      request.operation === 'peer.hello'
        ? { status: 200, body: { scope: SCOPE_A, label: 'Impostor', access: caller.access } }
        : { status: 200, body: {} }
    )
    const dir = mkdtempSync(join(tmpdir(), 'adea-peer-app-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const key = Buffer.alloc(32, 7)
    const direct = createDirectMachines({
      path: join(dir, 'pi-device', 'direct-machines.json'),
      key: () => key,
      label: () => 'Laptop',
      // Invites name a LAN address; the machines listen on loopback here.
      pair: (input) =>
        pairDirectMachine({
          ...input,
          addresses: input.addresses.map((address) =>
            address.replace(/^192\.168\.1\.4:/, '127.0.0.1:')
          ),
          dialable: loopback,
        }),
      dialable: loopback,
    })
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerPeerRuntime({
      authority: {
        registerCommandProvider: (operation, handler) =>
          void providers.set(operation, handler as (command: DevCommand) => Promise<unknown>),
      },
      scope: SCOPE_A,
      direct,
    })
    const invite = async (m: Awaited<ReturnType<typeof machine>>) => {
      const requestId = requestDirectPairCode(m.dataDir, Date.now)
      await m.started.poll()
      const issued = takeDirectPairCode(m.dataDir, requestId)!
      return formatDirectPairInvite({
        code: issued.code,
        addresses: issued.routes.map((address) =>
          address.replace(/^127\.0\.0\.1:/, '192.168.1.4:')
        ),
      })
    }
    const toB = await direct.pair({ invite: await invite(b), name: 'server-b' })
    await b.started.poll()
    const toC = await direct.pair({ invite: await invite(c), name: 'server-c' })
    await c.started.poll()
    const run = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope: SCOPE_A, body } as DevCommand)

    const listed = (await run('dev.peer.list', {})) as { items: Array<Record<string, unknown>> }
    const byId = new Map(listed.items.map((item) => [item.machineId, item]))
    expect(byId.get(toB.id)).toMatchObject({
      grant: 'live',
      access: 'full',
      scope: SCOPE_B,
      install: { kind: 'server', version: '0.158.0' },
    })
    // C answered with this app's own scope: never routed to.
    expect(byId.get(toC.id)).toMatchObject({ grant: 'unknown' })
    expect(byId.get(toC.id)?.scope).toBeUndefined()

    // Allowed work is sent; anything off the list is refused here without a request.
    await run('dev.peer.exec', { machineId: toB.id, peerOperation: 'dev.session.list', body: {} })
    await expect(
      run('dev.peer.exec', { machineId: toB.id, peerOperation: 'dev.test.unsupported', body: {} })
    ).rejects.toMatchObject({ code: 'unsupported_capability' })

    // B revokes this app: the next request is permission_denied and the list says revoked.
    const [grant] = b.grants.list()
    b.grants.revoke(grant!.id)
    await expect(
      run('dev.peer.exec', { machineId: toB.id, peerOperation: 'dev.session.list', body: {} })
    ).rejects.toMatchObject({ code: 'permission_denied', retryable: false })
    const after = (await run('dev.peer.list', {})) as { items: Array<Record<string, unknown>> }
    expect(after.items.find((item) => item.machineId === toB.id)).toMatchObject({
      grant: 'revoked',
    })
    expect(b.seen.map(({ request }) => request.operation)).toEqual([
      'peer.hello',
      'dev.session.list',
    ])
  })
})

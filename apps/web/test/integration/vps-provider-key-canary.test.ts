// A headless machine (a VPS running `adea serve`) enrolls through the real pairing routes, and a
// provider key is sent to it from a signed-in session as a sealed relay command. Afterwards no
// copy of the key, and no copy of the machine's secrets, is anywhere Adea keeps state: not in
// Postgres, not in the relay Durable Object's storage, not in a Worker response and not in a
// Worker log line (#188 acceptance: "a canary showing no provider key in Adea's Worker, Durable
// Object or Postgres").
//
// Lane: a normal part of `bun run test:integration`. It provisions its own disposable database
// from MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL, so it can read every table afterwards, and it
// fails rather than skips without one.
//
// What is real: the pairing client the CLI and desktop use (`pairPiDevice`, `derivePiDeviceIdentity`),
// the pairing, revoke and relay envelope route handlers with their desktop-session authentication
// and workspace authorization, the relay hub that backs the Durable Object, the relay's own
// sealing, and PostgreSQL. Only the Durable Object's storage is a map, copied on every read and
// write the way the real storage is, and the file-route factory is stubbed because Bun has no
// router context.
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  sealAuthenticatedRelayCommand,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  createDatabase,
  createUserWithAuthIdentity,
  createWorkspaceWithOwner,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import {
  canonicalUrl,
  createCanonicalDatabase,
  MIGRATION_ROLE,
  RUNTIME_ROLE,
} from '../../../../packages/db/tests/fixtures/canonical-boundary'
import { derivePiDeviceIdentity } from '../../../desktop/shell/src/pi-device/identity'
import { pairPiDevice, type PiDevicePairing } from '../../../desktop/shell/src/pi-device/pairing'
import {
  handleRelayObjectRequest,
  PiDeviceRelayHub,
  type RelayNamespace,
} from '../../src/server/pi-device-relay'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))

const provisioningUrl = process.env.MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL
if (!provisioningUrl)
  throw new Error(
    'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL is required: the provider-key canary reads every table of a disposable database and must not skip'
  )
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
const databaseName = `vps_provider_key_canary_${suffix}`
const shellOrigin = 'http://127.0.0.1:1420'
const routes = '../../src/start/routes/api/v1/workspaces/$workspaceId/runtime-nodes'

// Shaped like a real provider key, unique per run so an older run's rows can never satisfy it.
const providerKey = `sk-proj-ADEACANARY${randomBytes(24).toString('hex')}`

function databaseUrl(database: string): string {
  const url = new URL(provisioningUrl!)
  url.pathname = `/${database}`
  return url.toString()
}

/** Every spelling a secret could be stored or logged in. */
function spellings(secret: string | Buffer): string[] {
  const bytes = typeof secret === 'string' ? Buffer.from(secret) : secret
  return [
    ...(typeof secret === 'string' ? [secret] : []),
    bytes.toString('base64'),
    bytes.toString('base64url'),
    bytes.toString('hex'),
  ]
}

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>
type RouteModule = { Route: { options: { server: { handlers: Record<string, Handler> } } } }

const route = async (path: string) => (await import(path)) as RouteModule

const desktopHeaders = (auth: { credential: string; sessionId: string }) => ({
  authorization: `Desktop ${auth.credential}`,
  'x-adea-desktop-session': auth.sessionId,
  'content-type': 'application/json',
  origin: shellOrigin,
  'x-adea-client': 'desktop',
})

/** A Durable Object's storage over a map, copying values the way the real one does. */
function memoryStorage(stored: Map<string, unknown>) {
  return {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => {
      stored.set(key, structuredClone(value))
    },
    delete: async (key: string) => stored.delete(key),
    list: async ({ prefix }: { prefix: string }) =>
      new Map(
        [...stored.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([key, value]) => [key, structuredClone(value)])
      ),
  }
}

function relayState() {
  const sockets: never[] = []
  return { getWebSockets: () => sockets, acceptWebSocket: () => {} }
}

describe('a VPS enrolls and receives a provider key without Adea ever holding it (#188)', () => {
  let admin: ReturnType<typeof createDatabase>
  let migration: DatabaseConnection
  let runtime: DatabaseConnection
  let owner: UserPrincipalRef
  let outsider: UserPrincipalRef
  let workspaceId = ''
  let ownerAuth: { credential: string; sessionId: string }
  let outsiderAuth: { credential: string; sessionId: string }
  let previousEnvironment: Record<string, string | undefined>
  let envelopeRoute: typeof import('../../src/server/pi-device-relay-routes')
  let scope: typeof import('../../src/server/request-scope')
  const doStorage = new Map<string, unknown>()
  const hub = new PiDeviceRelayHub(
    { ...relayState(), storage: memoryStorage(doStorage) } as never,
    1_000
  )
  const namespace: RelayNamespace = {
    idFromName: (name) => name,
    get: () => ({
      fetch: (request: Request) =>
        handleRelayObjectRequest(hub, request, () => ({ client: {}, server: {} as never })),
    }),
  }
  const workerOutput: string[] = []
  const logged: string[] = []
  const spies: Array<{ mockRestore(): void }> = []
  const vpsSeed = randomBytes(32)
  const desktopSeed = randomBytes(32)
  let desktop: PiDevicePairing
  let vps: PiDevicePairing

  /** The Worker's own dispatch for the routes the pairing client calls. */
  async function worker(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const match = url.pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/runtime-nodes(\/pair)?$/u)
    if (!match) throw new Error(`no route for ${url.pathname}`)
    const module = await route(match[2] ? `${routes}/pair` : `${routes}/index`)
    const response = await scope.withRequestScope(() =>
      module.Route.options.server.handlers[request.method]!({
        request,
        params: { workspaceId: decodeURIComponent(match[1]!) },
      })
    )
    workerOutput.push(await response.clone().text())
    return response
  }

  /** Seals `POST /v1/credentials/create` with the provider key to the VPS's own relay key. */
  async function sealedProviderKey(target: PiDevicePairing, commandId: string) {
    const at = Date.now()
    const machine = await generateRelayEncryptionKeyPair()
    const session = await generateRelaySigningKeyPair('session')
    return sealAuthenticatedRelayCommand({
      workspaceId: target.controlPlaneWorkspaceId,
      targetDeviceId: target.runtimeNodeRefId,
      commandId,
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + 10 * 60_000).toISOString(),
      plaintext: new TextEncoder().encode(
        JSON.stringify({
          method: 'POST',
          path: '/v1/credentials/create',
          body: { provider: 'openai', label: 'Canary', secret: providerKey },
        })
      ),
      recipient: { keyId: machine.keyId, publicKey: machine.publicKey },
      sender: {
        keyId: session.keyId,
        principalId: `user:${owner.userId}`,
        privateKey: session.privateKey,
      },
      returnKey: await generateRelayEncryptionKeyPair(),
    })
  }

  async function postEnvelope(
    auth: { credential: string; sessionId: string },
    target: PiDevicePairing,
    envelope: unknown,
    queue: boolean,
    relay: RelayNamespace = namespace
  ) {
    const request = new Request(
      `https://octy.invalid/api/v1/workspaces/${workspaceId}/runtime-nodes/${target.runtimeNodeId}/relay${queue ? '?queue=1' : ''}`,
      { method: 'POST', headers: desktopHeaders(auth), body: JSON.stringify(envelope) }
    )
    const response = await scope.withRequestScope(() =>
      envelopeRoute.handlePiDeviceRelayEnvelope(
        request,
        { workspaceId, runtimeNodeId: target.runtimeNodeId },
        { namespace: relay }
      )
    )
    workerOutput.push(await response.clone().text())
    return response
  }

  /** Every row of every table, read as the instance superuser so no policy hides a row. */
  async function everyRow(): Promise<string> {
    const tables = await admin.client.unsafe<Array<{ schema: string; name: string }>>(
      `select table_schema as schema, table_name as name from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`
    )
    expect(tables.length).toBeGreaterThan(20)
    const rows: string[] = []
    for (const table of tables) {
      const read = await admin.client.unsafe<Array<{ row: string }>>(
        `select t::text as row from "${table.schema}"."${table.name}" t`
      )
      for (const { row } of read) rows.push(row)
    }
    return rows.join('\n')
  }

  beforeAll(async () => {
    const setup = createDatabase(databaseUrl('postgres'))
    await createCanonicalDatabase(setup.client, databaseUrl, databaseName)
    await setup.close()
    admin = createDatabase(databaseUrl(databaseName))
    migration = createDatabase(
      canonicalUrl(databaseUrl(databaseName), databaseName, MIGRATION_ROLE)
    )
    runtime = createDatabase(canonicalUrl(databaseUrl(databaseName), databaseName, RUNTIME_ROLE))
    await migrate(migration.db, {
      migrationsFolder: resolve(import.meta.dir, '../../../../packages/db/drizzle'),
    })
    previousEnvironment = {
      DATABASE_URL: process.env.DATABASE_URL,
      NODE_ENV: process.env.NODE_ENV,
    }
    process.env.DATABASE_URL = canonicalUrl(databaseUrl(databaseName), databaseName, RUNTIME_ROLE)
    process.env.NODE_ENV = 'test'

    scope = await import('../../src/server/request-scope')
    envelopeRoute = await import('../../src/server/pi-device-relay-routes')
    const desktopAuth = await import('../../src/server/desktop-auth')

    owner = await createUserWithAuthIdentity(runtime.db, {
      identity: { provider: 'vps-canary', subject: `owner-${suffix}` },
      profile: { displayName: 'VPS owner' },
    })
    outsider = await createUserWithAuthIdentity(runtime.db, {
      identity: { provider: 'vps-canary', subject: `outsider-${suffix}` },
      profile: { displayName: 'Not a member' },
    })
    workspaceId = (
      await createWorkspaceWithOwner(runtime.db, {
        idempotencyKey: `vps-canary-${suffix}`,
        name: 'VPS canary',
        owner,
      })
    ).workspace.id
    const issue = (userId: string, email: string) =>
      scope.withRequestScope(() =>
        desktopAuth.desktopSessionService(runtime.db).issue({
          email,
          providerExpiresAt: Date.now() + 3_600_000,
          providerSessionId: `provider-${userId}`,
          userId,
        })
      )
    ownerAuth = await issue(owner.userId, 'owner@example.test')
    outsiderAuth = await issue(outsider.userId, 'outsider@example.test')

    // Worker log lines are captured from here on, so the scan sees anything a handler logs.
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const)
      spies.push(
        spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(
            args.map((arg) => (typeof arg === 'string' ? arg : Bun.inspect(arg))).join(' ')
          )
        })
      )

    const { MINIMUM_DEVICE_SOFTWARE_VERSION } =
      await import('../../src/server/runtime-node-request')
    const pair = (seed: Buffer, displayName: string, platform: string) =>
      pairPiDevice({
        cloudOrigin: 'https://octy.invalid',
        shellOrigin,
        session: ownerAuth,
        workspaceId,
        identity: derivePiDeviceIdentity(seed),
        displayName,
        platform,
        softwareVersion: MINIMUM_DEVICE_SOFTWARE_VERSION,
        fetchImpl: worker as typeof fetch,
      })
    // The desktop pairs first and is the primary device; the VPS is a second machine.
    desktop = await pair(desktopSeed, 'Desk', 'darwin-arm64')
    vps = await pair(vpsSeed, 'Hetzner VPS', 'linux-x64')
  })

  afterAll(async () => {
    for (const spy of spies) spy.mockRestore()
    for (const [name, value] of Object.entries(previousEnvironment ?? {})) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await Promise.allSettled([runtime?.close(), migration?.close(), admin?.close()])
    const teardown = createDatabase(databaseUrl('postgres'))
    await teardown.client.unsafe(`drop database if exists "${databaseName}" with (force)`)
    await teardown.close()
  })

  test('the VPS is its own machine, and the desktop stays the primary device', () => {
    expect(vps.runtimeNodeRefId).not.toBe(desktop.runtimeNodeRefId)
    expect(vps.relay.primaryDeviceId).toBe(desktop.runtimeNodeRefId)
    expect(desktop.relay.primaryDeviceId).toBe(desktop.runtimeNodeRefId)
  })

  test('a non-member cannot hand the VPS a command, and the relay keeps nothing from the attempt', async () => {
    const refused = await postEnvelope(
      outsiderAuth,
      vps,
      await sealedProviderKey(vps, `cmd_${'a'.repeat(32)}`),
      true
    )
    expect([403, 404]).toContain(refused.status)
    expect(doStorage.size).toBe(0)
  })

  test('the provider key is queued for the offline VPS sealed, and only for that machine', async () => {
    const commandId = `cmd_${'b'.repeat(32)}`
    const queued = await postEnvelope(ownerAuth, vps, await sealedProviderKey(vps, commandId), true)
    expect(queued.status).toBe(202)
    expect(await queued.json()).toMatchObject({ code: 'RELAY_DEVICE_OFFLINE', queued: true })
    const stored = JSON.stringify([...doStorage.entries()])
    // The scan reads the queue: the command id and the target machine are there in the clear.
    expect(stored).toContain(commandId)
    expect(stored).toContain(vps.runtimeNodeRefId)
    expect(stored).not.toContain(desktop.runtimeNodeRefId)

    // Without a queue the offline machine refuses outright; nothing moves to the desktop.
    const refused = await postEnvelope(
      ownerAuth,
      vps,
      await sealedProviderKey(vps, `cmd_${'c'.repeat(32)}`),
      false
    )
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'RELAY_DEVICE_OFFLINE', queued: false })
  })

  test('a machine that took the envelope but never answered is a 502 relay code, not a worker error', async () => {
    // The relay object answers 502 when the machine's socket dropped or timed out mid-command.
    const unanswered: RelayNamespace = {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 502 }) }),
    }
    const lost = await postEnvelope(
      ownerAuth,
      vps,
      await sealedProviderKey(vps, `cmd_${'f'.repeat(32)}`),
      false,
      unanswered
    )
    expect(lost.status).toBe(502)
    expect(await lost.json()).toEqual({ code: 'RELAY_UNAVAILABLE' })
  })

  test('an envelope naming another machine is refused, so a command cannot be redirected', async () => {
    const misdirected = await postEnvelope(
      ownerAuth,
      desktop,
      await sealedProviderKey(vps, `cmd_${'d'.repeat(32)}`),
      true
    )
    expect(misdirected.status).toBe(400)
  })

  test('once the VPS is revoked it gets no new commands, and its registration stays', async () => {
    const revoke = await route(`${routes}/$runtimeNodeId/revoke`)
    const revoked = await scope.withRequestScope(() =>
      revoke.Route.options.server.handlers.POST!({
        request: new Request(
          `https://octy.invalid/api/v1/workspaces/${workspaceId}/runtime-nodes/${vps.runtimeNodeId}/revoke`,
          {
            method: 'POST',
            headers: desktopHeaders(ownerAuth),
            body: JSON.stringify({ reason: 'canary revoke' }),
          }
        ),
        params: { workspaceId, runtimeNodeId: vps.runtimeNodeId },
      })
    )
    expect(revoked.status).toBe(200)
    workerOutput.push(await revoked.clone().text())
    const before = JSON.stringify([...doStorage.entries()])
    const refused = await postEnvelope(
      ownerAuth,
      vps,
      await sealedProviderKey(vps, `cmd_${'e'.repeat(32)}`),
      true
    )
    expect(refused.status).toBe(400)
    expect(JSON.stringify([...doStorage.entries()])).toBe(before)
    // Re-pairing around the revocation is refused too: the VPS stays revoked.
    await expect(
      pairPiDevice({
        cloudOrigin: 'https://octy.invalid',
        shellOrigin,
        session: ownerAuth,
        workspaceId,
        identity: derivePiDeviceIdentity(vpsSeed),
        displayName: 'Hetzner VPS',
        platform: 'linux-x64',
        softwareVersion: (await import('../../src/server/runtime-node-request'))
          .MINIMUM_DEVICE_SOFTWARE_VERSION,
        fetchImpl: worker as typeof fetch,
      })
    ).rejects.toThrow()
  })

  test('no provider key and no machine secret is in Postgres, the Durable Object, a response or a log', async () => {
    const rows = await everyRow()
    const durableObject = JSON.stringify([...doStorage.entries()])
    const responses = workerOutput.join('\n')
    const logs = logged.join('\n')
    // The scan reads real data: the VPS's public signing key is in Postgres, its queue in the DO.
    expect(rows).toContain(derivePiDeviceIdentity(vpsSeed).signingPublicKey)
    expect(rows).toContain(vps.runtimeNodeRefId)
    expect(durableObject).toContain(`cmd_${'b'.repeat(32)}`)

    const secrets: Array<[string, string | Buffer]> = [['provider key', providerKey]]
    for (const [machine, seed] of [
      ['vps', vpsSeed],
      ['desktop', desktopSeed],
    ] as const) {
      const identity = derivePiDeviceIdentity(seed)
      secrets.push(
        [`${machine} seed`, seed],
        [`${machine} host secret`, identity.hostSecret],
        [`${machine} content key seed`, identity.contentKeySeed],
        [`${machine} relay signing seed`, identity.relaySecrets.signingSeed],
        [`${machine} relay encryption key`, identity.relaySecrets.encryptionPrivateKey]
      )
    }
    for (const [name, secret] of secrets)
      for (const spelling of spellings(secret))
        for (const [place, text] of [
          ['Postgres', rows],
          ['Durable Object', durableObject],
          ['Worker responses', responses],
          ['Worker logs', logs],
        ] as const)
          expect({ name, place, found: text.includes(spelling) }).toEqual({
            name,
            place,
            found: false,
          })
  })
})

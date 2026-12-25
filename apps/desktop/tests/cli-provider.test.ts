// `adea provider`: a provider key goes from this machine's terminal to its own Pi host on loopback,
// and nowhere else. The cloud is asked only who may manage the workspace's keys.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { providerServeState, runProviderCommand } from '../shell/src/cli/provider'
import { saveCliSession } from '../shell/src/cli/sign-in'
import { writeServeStatus } from '../shell/src/cli/state'
import {
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
  derivePiDeviceIdentity,
} from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { fakeHostModels } from './support/fake-host-models'

const WORKSPACE = '0b4f3f5e-2f1a-4c39-8d2e-7a6b5c4d3e2f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const KEY_ID = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const HELD = 'crd_01JABCDEF0123456789ABCDEFG'
const SECRET = 'sk-test-0123456789abcdef-never-printed'
const seed = Buffer.alloc(32, 7)
const identity = derivePiDeviceIdentity(seed)
const LOCAL_PAIRING = deriveLocalPiDevicePairing(seed, identity)
const CLOUD = 'https://octy.ink'
const SESSION = Object.freeze({
  credential: 'c'.repeat(43),
  sessionId: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
})

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const record = (extra: Record<string, unknown> = {}, workspaceId = CP_WORKSPACE) => ({
  workspaceId,
  credentialId: HELD,
  provider: 'openai',
  connectorRef: 'openai:default',
  revision: 3,
  createdAt: '2026-10-30T15:00:00.000Z',
  status: 'active',
  ...extra,
})

function setup(
  options: {
    serving?: boolean
    /** Serve runs with no workspace: the direct-only host, on its device-local pairing. */
    direct?: boolean
    /** The serve status line serve last wrote; `running` by default. */
    serveStatus?: string
    /** The Control Plane workspace serve reports its host runs on (direct only). */
    hostWorkspaceId?: string | null
    pid?: number
    seeded?: boolean
    signedIn?: boolean
    hostReady?: boolean
    managerStatus?: number
    pairStatus?: number
    pairCode?: string
    secret?: string | null
    serveName?: string
    models?: ReturnType<typeof fakeHostModels>
  } = {}
) {
  const models = options.models ?? fakeHostModels()
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-cli-provider-'))
  directories.push(dataDir)
  const backing = createInMemoryVaultKeyStore()
  let seedReads = 0
  // Counts the seed reads: each is a keychain spawn on a real machine.
  const store: typeof backing = {
    ...backing,
    get(service, account) {
      if (service === PI_DEVICE_SEED_SERVICE && account === PI_DEVICE_SEED_ACCOUNT) seedReads += 1
      return backing.get(service, account)
    },
  }
  if (options.seeded !== false) store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
  if (options.signedIn ?? !options.direct) saveCliSession(store, SESSION)
  if (options.serving !== false)
    writeServeStatus(dataDir, {
      pid: options.pid ?? process.pid,
      status: options.serveStatus ?? 'running',
      workspaceId: options.direct ? null : WORKSPACE,
      hostPort: 3210,
      ...(options.serveName ? { displayName: options.serveName } : {}),
      ...(options.direct
        ? {
            hostWorkspaceId:
              options.hostWorkspaceId === undefined
                ? LOCAL_PAIRING.controlPlaneWorkspaceId
                : options.hostWorkspaceId,
          }
        : {}),
      startedAt: 't',
      updatedAt: 't',
    })
  const hostWorkspace = options.direct ? LOCAL_PAIRING.controlPlaneWorkspaceId : CP_WORKSPACE
  const urls: string[] = []
  const hostBodies: Array<{ path: string; body: Record<string, any> }> = []
  const hostAuthorizations: string[] = []
  const cloudBodies: string[] = []
  const fetchImpl = (async (input: URL | string | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request ? request.url : String(input))
    urls.push(url.origin + url.pathname)
    if (url.origin === 'http://127.0.0.1:3210') {
      if (url.pathname === '/ready')
        return new Response('ok', { status: options.hostReady === false ? 503 : 200 })
      const body = JSON.parse(String(init?.body))
      hostBodies.push({ path: url.pathname, body })
      hostAuthorizations.push(String(new Headers(init?.headers).get('authorization')))
      const answer = (data: unknown) =>
        Response.json({ requestId: body.requestId, correlation: body.correlation, data })
      if (url.pathname === '/v1/credentials/list')
        return answer({ credentials: [record({}, hostWorkspace)] })
      if (url.pathname === '/v1/credentials/revoke')
        return answer({ credential: record({ status: 'revoked' }, hostWorkspace) })
      return answer({ credential: record({ revision: 4 }, hostWorkspace) })
    }
    const pairing =
      url.pathname.endsWith('/runtime-nodes/pair') ||
      (url.pathname.endsWith('/runtime-nodes') && request?.method !== 'GET')
    if (pairing) {
      cloudBodies.push(String(init?.body))
      if (options.pairStatus)
        return Response.json(
          { code: options.pairCode ?? 'revoked' },
          { status: options.pairStatus }
        )
      if (url.pathname.endsWith('/runtime-nodes'))
        return Response.json({ challenge: { challengeId: 'c', nonce: 'n' }, node: null })
      return Response.json({
        node: {
          id: 'node-1',
          controlPlaneRuntimeNodeRefId: NODE_REF,
          pairingState: 'paired',
          keys: [
            {
              keyId: KEY_ID,
              role: 'signing',
              publicKey: identity.signingPublicKey,
              retiredAt: null,
            },
          ],
        },
        piHost: {
          controlPlaneWorkspaceId: CP_WORKSPACE,
          assertionIssuer: `https://runtime-nodes.adea.invalid/${NODE_REF}`,
          relay: {
            principalId: 'user:user-1',
            primaryDeviceId: NODE_REF,
            primarySigningPublicKey: identity.signingPublicKey,
          },
        },
      })
    }
    // The only other cloud calls: may this account manage the workspace, or a machine of its own.
    cloudBodies.push(request ? await request.clone().text() : String(init?.body ?? ''))
    const status = options.managerStatus ?? 200
    return Response.json(status === 200 ? { invitations: [] } : { code: 'forbidden' }, { status })
  }) as typeof fetch
  const out: string[] = []
  const err: string[] = []
  const prompts: string[] = []
  const run = (args: string[]) =>
    runProviderCommand({
      args,
      dataDir,
      cloudOrigin: CLOUD,
      store,
      softwareVersion: '0.112.0',
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      readSecret: async (question) => {
        prompts.push(question)
        return options.secret === undefined ? SECRET : options.secret
      },
      fetchImpl,
      modelConnections: async () => models.client,
    })
  const everything = () => JSON.stringify({ out, err, prompts, urls, cloudBodies })
  return {
    run,
    out,
    err,
    prompts,
    urls,
    hostBodies,
    hostAuthorizations,
    cloudBodies,
    everything,
    store,
    models,
    seedReads: () => seedReads,
  }
}

describe('adea provider', () => {
  test('add reads the key without echo and sends it to the loopback host only', async () => {
    const t = setup()
    expect(await t.run(['add'])).toBe(0)
    expect(t.prompts).toEqual(['openai API key (not shown): '])
    const [call] = t.hostBodies
    expect(call!.path).toBe('/v1/credentials/create')
    expect(call!.body.payload.secret).toBe(SECRET)
    expect(call!.body.payload.provider).toBe('openai')
    // Nothing the cloud saw, and nothing printed, carries the key.
    expect(t.everything()).not.toContain(SECRET)
    for (const url of t.urls) {
      if (!url.startsWith('http://127.0.0.1:3210')) expect(url.startsWith(CLOUD)).toBe(true)
    }
    expect(t.out.join('\n')).toContain('Added')
  })

  test('add sets up the key’s models, and the first one Octy runs on', async () => {
    const t = setup()
    expect(await t.run(['add'])).toBe(0)
    // Registered from the key it saved, then the workspace's lead gets the recommended model.
    expect(t.models.connections).toHaveLength(1)
    expect(t.models.defaults()?.lead?.providerModel).toBe('gpt-5.5')
    expect(t.out.join('\n')).toContain('Octy runs on openai/gpt-5.5')
    expect(t.everything()).not.toContain(SECRET)
  })

  test('a key whose models cannot be set up says how to finish, and exits 1', async () => {
    const t = setup({ models: fakeHostModels({ refuse: true }) })
    expect(await t.run(['add'])).toBe(1)
    expect(t.out.join('\n')).toContain('Added')
    expect(t.err.join('\n')).toContain(`adea provider setup ${HELD}`)
  })

  test('setup sets up a saved key’s models again, and only for an active key', async () => {
    const t = setup()
    expect(await t.run(['setup', HELD])).toBe(0)
    expect(t.models.connections).toHaveLength(1)
    // Running it again reuses the same registration rather than adding a duplicate.
    expect(await t.run(['setup', HELD])).toBe(0)
    expect(t.models.connections).toHaveLength(1)
    expect(await t.run(['setup', 'crd_01JABCDEF0123456789ABCDEFZ'])).toBe(1)
    expect(t.prompts).toEqual([])
  })

  test('it pairs under the name serve runs with, so a key never renames the machine', async () => {
    const named = setup({ serveName: 'r266-vps' })
    expect(await named.run(['add'])).toBe(0)
    const pair = named.cloudBodies.find((body) => body.includes('displayName'))
    expect(JSON.parse(pair!).displayName).toBe('r266-vps')
    // A status from an older serve, with no name recorded, keeps the host name as before.
    const unnamed = setup()
    expect(await unnamed.run(['add'])).toBe(0)
    const fallback = unnamed.cloudBodies.find((body) => body.includes('displayName'))
    expect(JSON.parse(fallback!).displayName).toBe(hostname())
  })

  test('list prints the machine’s keys and never a secret', async () => {
    const t = setup()
    expect(await t.run(['list'])).toBe(0)
    expect(t.out[0]).toContain(HELD)
    expect(t.out[0]).toContain('revision 3')
    expect(t.prompts).toEqual([])
    // The device seed is read once and serves both the pairing and the loopback host.
    expect(t.seedReads()).toBe(1)
  })

  test('rotate looks up the revision, then replaces the secret', async () => {
    const t = setup()
    expect(await t.run(['rotate', HELD])).toBe(0)
    expect(t.hostBodies.map((call) => call.path)).toEqual([
      '/v1/credentials/list',
      '/v1/credentials/rotate',
    ])
    expect(t.hostBodies[1]!.body.payload.secret).toBe(SECRET)
    expect(t.everything()).not.toContain(SECRET)
  })

  test('revoke needs no secret', async () => {
    const t = setup()
    expect(await t.run(['revoke', HELD])).toBe(0)
    expect(t.prompts).toEqual([])
    expect(t.out.join('\n')).toContain('Revoked')
  })

  test('argument mistakes are refused before anything is read or sent', async () => {
    const t = setup()
    expect(await t.run([])).toBe(2)
    expect(await t.run(['revoke', 'not-an-id'])).toBe(2)
    expect(await t.run(['add', 'Bad Provider'])).toBe(2)
    expect(await t.run(['add', 'amazon-bedrock'])).toBe(1)
    expect(t.prompts).toEqual([])
    expect(t.urls).toEqual([])
  })

  test('an empty or missing key is refused and nothing is sent', async () => {
    for (const secret of [null, '   ']) {
      const t = setup({ secret })
      expect(await t.run(['add'])).toBe(1)
      expect(t.err.join('\n')).toContain('no key was given')
      expect(t.hostBodies).toEqual([])
    }
  })

  test('it needs adea serve running, a ready host and a sign-in', async () => {
    const stopped = setup({ serving: false })
    expect(await stopped.run(['list'])).toBe(1)
    expect(stopped.err.join('\n')).toContain('adea serve is not running')
    const out = setup({ signedIn: false })
    expect(await out.run(['list'])).toBe(1)
    expect(out.err.join('\n')).toContain('adea login')
    const unready = setup({ hostReady: false })
    expect(await unready.run(['add'])).toBe(1)
    expect(unready.err.join('\n')).toContain('not ready')
    expect(unready.prompts).toEqual([])
  })

  test('an account that may not manage keys is told so, and the key goes nowhere', async () => {
    const forbidden = setup({ managerStatus: 403 })
    expect(await forbidden.run(['add'])).toBe(1)
    expect(forbidden.err.join('\n')).toContain('may not add keys here')
    expect(forbidden.hostBodies).toEqual([])
    const expired = setup({ managerStatus: 401 })
    expect(await expired.run(['add'])).toBe(1)
    expect(expired.err.join('\n')).toContain('adea login')
    expect(expired.hostBodies).toEqual([])
    expect(forbidden.everything()).not.toContain(SECRET)
  })

  test('a too-old adea is told to update, and a revoked machine to check status', async () => {
    const old = setup({ pairStatus: 426, pairCode: 'update_required' })
    expect(await old.run(['list'])).toBe(1)
    expect(old.err.join('\n')).toContain('adea update')
    const revoked = setup({ pairStatus: 403, pairCode: 'revoked' })
    expect(await revoked.run(['list'])).toBe(1)
    expect(revoked.err.join('\n')).toContain('adea status')
  })

  test('a serve that is running but not serving yet is not called stopped', async () => {
    const starting = setup({ serveStatus: 'host_starting' })
    expect(await starting.run(['add'])).toBe(1)
    const said = starting.err.join('\n')
    expect(said).toContain('adea serve is running')
    expect(said).toContain('host_starting')
    expect(said).not.toContain('not running')
    expect(starting.prompts).toEqual([])
    expect(starting.urls).toEqual([])
    // A status line that is not a plain status name is not repeated.
    const odd = setup({ serveStatus: 'Weird \u001b[31mline' })
    expect(await odd.run(['list'])).toBe(1)
    expect(odd.err.join('\n')).not.toContain('Weird')
    // A serve whose process is gone is not running, whatever its file says.
    const dead = setup({ pid: 2 ** 22 + 12_345 })
    expect(await dead.run(['list'])).toBe(1)
    expect(dead.err.join('\n')).toContain('adea serve is not running here')
  })

  test('the serve state names each case', () => {
    const serve = {
      pid: 1,
      status: 'running',
      workspaceId: null,
      hostPort: 3210,
      hostWorkspaceId: LOCAL_PAIRING.controlPlaneWorkspaceId,
      startedAt: 't',
      updatedAt: 't',
    }
    const alive = () => true
    expect(providerServeState(undefined, alive)).toEqual({ kind: 'not_running' })
    expect(providerServeState(serve, () => false)).toEqual({ kind: 'not_running' })
    expect(providerServeState({ ...serve, status: 'stopped' }, alive)).toEqual({
      kind: 'not_running',
    })
    expect(providerServeState({ ...serve, status: 'idle' }, alive)).toEqual({
      kind: 'not_serving',
      status: 'idle',
    })
    expect(providerServeState(serve, alive)).toEqual({ kind: 'this_machine', serve })
    expect(providerServeState({ ...serve, workspaceId: WORKSPACE }, alive)).toMatchObject({
      kind: 'workspace',
      workspaceId: WORKSPACE,
    })
  })
})

describe('adea provider on a direct-only host (serve with no workspace)', () => {
  test('add puts the key in this machine’s own host, with no account and no cloud', async () => {
    const t = setup({ direct: true })
    expect(await t.run(['add', 'anthropic'])).toBe(0)
    expect(t.prompts).toEqual(['anthropic API key (not shown): '])
    expect(t.hostBodies.map((call) => call.path)).toEqual(['/v1/credentials/create'])
    const [call] = t.hostBodies
    expect(call!.body.payload.secret).toBe(SECRET)
    expect(call!.body.payload.provider).toBe('anthropic')
    // Addressed to the device-local host serve runs, and signed by this machine's local key.
    expect(call!.body.workspaceId).toBe(LOCAL_PAIRING.controlPlaneWorkspaceId)
    expect(t.hostAuthorizations[0]).toStartWith('Bearer ')
    const claims = JSON.parse(
      Buffer.from(t.hostAuthorizations[0]!.slice(7).split('.')[1]!, 'base64url').toString()
    )
    expect(claims.issuer).toBe(LOCAL_PAIRING.assertionIssuer)
    // Nothing went anywhere but loopback, and the key is never printed.
    expect(t.urls.every((url) => url.startsWith('http://127.0.0.1:3210/'))).toBe(true)
    expect(t.cloudBodies).toEqual([])
    expect(t.everything()).not.toContain(SECRET)
    expect(t.out.join('\n')).toContain('Added')
  })

  test('list, rotate and revoke work there too, still loopback only', async () => {
    const t = setup({ direct: true })
    expect(await t.run(['list'])).toBe(0)
    expect(t.out[0]).toContain(HELD)
    expect(await t.run(['rotate', HELD])).toBe(0)
    expect(await t.run(['revoke', HELD])).toBe(0)
    expect(t.hostBodies.map((call) => call.path)).toEqual([
      '/v1/credentials/list',
      '/v1/credentials/list',
      '/v1/credentials/rotate',
      '/v1/credentials/revoke',
    ])
    expect(t.urls.every((url) => url.startsWith('http://127.0.0.1:3210/'))).toBe(true)
    expect(t.everything()).not.toContain(SECRET)
  })

  test('a signed-in machine serving no workspace still asks no cloud', async () => {
    const t = setup({ direct: true, signedIn: true })
    expect(await t.run(['add'])).toBe(0)
    expect(t.cloudBodies).toEqual([])
    expect(t.urls.every((url) => url.startsWith('http://127.0.0.1:3210/'))).toBe(true)
  })

  test('a host that is not this secret store’s device-local one gets no key', async () => {
    for (const hostWorkspaceId of [null, 'wsp_01JABCDEF0123456789ABCDEFZ']) {
      const t = setup({ direct: true, hostWorkspaceId })
      expect(await t.run(['add'])).toBe(1)
      expect(t.err.join('\n')).toContain('not running this machine’s own Pi agent')
      expect(t.prompts).toEqual([])
      expect(t.hostBodies).toEqual([])
    }
  })

  test('with no device seed it refuses, and makes none', async () => {
    const t = setup({ direct: true, seeded: false })
    expect(await t.run(['list'])).toBe(1)
    expect(t.hostBodies).toEqual([])
    expect(t.store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)).toBeUndefined()
  })

  test('an unready host is named as such, before any key is read', async () => {
    const t = setup({ direct: true, hostReady: false })
    expect(await t.run(['add'])).toBe(1)
    expect(t.err.join('\n')).toContain('not ready')
    expect(t.prompts).toEqual([])
  })
})

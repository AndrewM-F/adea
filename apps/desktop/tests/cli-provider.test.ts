// `adea provider`: a provider key goes from this machine's terminal to its own Pi host on loopback,
// and nowhere else. The cloud is asked only who may manage the workspace's keys.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { runProviderCommand } from '../shell/src/cli/provider'
import { saveCliSession } from '../shell/src/cli/sign-in'
import { writeServeStatus } from '../shell/src/cli/state'
import {
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
  derivePiDeviceIdentity,
} from '../shell/src/pi-device/identity'

const WORKSPACE = '0b4f3f5e-2f1a-4c39-8d2e-7a6b5c4d3e2f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const KEY_ID = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const HELD = 'crd_01JABCDEF0123456789ABCDEFG'
const SECRET = 'sk-test-0123456789abcdef-never-printed'
const seed = Buffer.alloc(32, 7)
const identity = derivePiDeviceIdentity(seed)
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

const record = (extra: Record<string, unknown> = {}) => ({
  workspaceId: CP_WORKSPACE,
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
    signedIn?: boolean
    hostReady?: boolean
    managerStatus?: number
    pairStatus?: number
    pairCode?: string
    secret?: string | null
  } = {}
) {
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
  store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
  if (options.signedIn !== false) saveCliSession(store, SESSION)
  if (options.serving !== false)
    writeServeStatus(dataDir, {
      pid: process.pid,
      status: 'running',
      workspaceId: WORKSPACE,
      hostPort: 3210,
      startedAt: 't',
      updatedAt: 't',
    })
  const urls: string[] = []
  const hostBodies: Array<{ path: string; body: Record<string, any> }> = []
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
      const answer = (data: unknown) =>
        Response.json({ requestId: body.requestId, correlation: body.correlation, data })
      if (url.pathname === '/v1/credentials/list') return answer({ credentials: [record()] })
      if (url.pathname === '/v1/credentials/revoke')
        return answer({ credential: record({ status: 'revoked' }) })
      return answer({ credential: record({ revision: 4 }) })
    }
    if (url.pathname.endsWith('/runtime-nodes') || url.pathname.endsWith('/runtime-nodes/pair')) {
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
    // The only other cloud call: may this account manage the workspace.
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
    })
  const everything = () => JSON.stringify({ out, err, prompts, urls, cloudBodies })
  return {
    run,
    out,
    err,
    prompts,
    urls,
    hostBodies,
    cloudBodies,
    everything,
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
    expect(forbidden.err.join('\n')).toContain('owners and admins only')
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
})

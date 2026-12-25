// Direct pairing end to end on loopback: the CLI's listener and pairing state in front of a stand-in
// Pi host that verifies every envelope against the keyring it was handed, exactly as the packaged
// host does, and Adea's client pairing with the code and then sending sealed commands.
import { afterEach, describe, expect, jest, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AuthenticatedRelayError,
  DeviceRelayRequestSchema,
  generateRelaySigningKeyPair,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayResult,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  DIRECT_PAIR_CODE_ATTEMPTS,
  DIRECT_PAIR_CODE_TTL_MS,
  DIRECT_CONTENT_KEYS_PATH,
  DIRECT_KEYRING_PATH,
  DIRECT_PAIR_HELLO_PATH,
  canonicalDirectPairCode,
  formatDirectPairInvite,
  generateDirectPairCode,
  parseDirectPairHello,
  parseDirectPairInvite,
} from '../../../packages/types/src/direct-pair'
import { piRelayKeyFingerprint } from '../../../packages/types/src/pi-device-relay'
import { deriveContentKey, openContent } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  directContentKeyStatePath,
  directContentKeyWraps,
} from '../shell/src/pi-device/direct-content-keys'
import {
  DirectPairError,
  DirectPairSessionRevokedError,
  openDirectMachineSession,
  pairDirectMachine,
} from '../shell/src/pi-device/direct-client'
import {
  approveDirectSession,
  directKeyringSessions,
  readDirectKeyring,
  revokeDirectSessions,
} from '../shell/src/pi-device/direct-keyring'
import {
  createDirectListenerHandler,
  directListenAddresses,
  isLanAddress,
  isTailscaleAddress,
} from '../shell/src/pi-device/direct-listener'
import {
  createDirectPairing,
  DIRECT_PAIR_ATTEMPTS_PER_NETWORK,
  peerNetwork,
} from '../shell/src/pi-device/direct-pairing'
import { startDirectService } from '../shell/src/cli/direct'
import {
  readApprovedRelaySessions,
  readDirectPairRequest,
  requestDirectPairCode,
  requestRelayRevocation,
  takeDirectPairCode,
} from '../shell/src/cli/state'
import { registerDirectMachinesRuntime } from '../shell/src/dev-runtime/machines/direct-register'
import { directLeadHost, openDirectHostSession } from '../shell/src/local-agent/direct-host'
import { createDirectMachines, directPairLabel } from '../shell/src/pi-device/direct-machines'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { decodeDirectMachine, type DevCommand } from '../../../packages/types/src/dev-runtime'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { controlGrantsPath, createControlGrantStore } from '../shell/src/pi-device/control-grants'
import {
  DIRECT_REVERSE_OFFER_PATH,
  sealDirectReverseOffer,
} from '../shell/src/pi-device/direct-reverse-offer'
import {
  controlGrantSources,
  registerControlLinksRuntime,
} from '../shell/src/dev-runtime/machines/control-register'
import {
  decodeMachineControlGrant,
  type MachineControlGrant,
} from '../../../packages/types/src/dev-runtime'

const cleanups: Array<() => void> = []
/** These tests dial loopback, which a real invite may never name. */
const loopback = (address: string) => address.startsWith('127.0.0.1:')
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** The Pi host's relay routes, as the packaged host answers them. */
async function startStandInHost(
  seed: Buffer,
  identity: ReturnType<typeof derivePiDeviceIdentity>,
  pairing: ReturnType<typeof deriveLocalPiDevicePairing>
) {
  const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const pinned = {
    primaryDeviceId: pairing.relay.primaryDeviceId,
    keyId: signing.keyId,
    publicKey: signing.publicKey,
  }
  const replay = new InMemoryRelayReplayStore()
  let keyring: AuthorizedSenderKeyring | undefined
  const runs: string[] = []
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const text = await request.text()
      if (pathname === '/v1/relay/keyring' && request.method === 'PUT') {
        try {
          keyring = await verifyAuthorizedSenderKeyring({
            keyring: JSON.parse(text),
            pinned,
            workspaceId: pairing.controlPlaneWorkspaceId,
            minimumRevision: keyring?.revision ?? 1,
          })
          return answer(200, { revision: keyring.revision })
        } catch (error) {
          if (error instanceof AuthenticatedRelayError) return answer(400, { code: error.code })
          throw error
        }
      }
      if (pathname === '/v1/relay/envelopes' && request.method === 'POST') {
        if (!keyring) return answer(400, { code: 'RELAY_KEYRING_INVALID' })
        let opened
        try {
          opened = await openAuthenticatedRelayCommand({
            envelope: JSON.parse(text),
            recipient: encryption,
            deviceId: pairing.runtimeNodeRefId,
            workspaceId: pairing.controlPlaneWorkspaceId,
            keyring,
            replay,
          })
        } catch (error) {
          if (!(error instanceof AuthenticatedRelayError)) throw error
          return answer(401, { code: error.code })
        }
        const command = DeviceRelayRequestSchema.parse(
          JSON.parse(new TextDecoder().decode(opened.plaintext))
        )
        runs.push(`${command.method} ${command.path}`)
        const result = await sealAuthenticatedRelayResult({
          command: opened.header,
          payloadType: 'device_response',
          payloadSchemaVersion: 1,
          plaintext: new TextEncoder().encode(
            JSON.stringify({ status: 200, body: { ran: command.path } })
          ),
          device: {
            keyId: signing.keyId,
            principalId: pairing.relay.principalId,
            privateKey: signing.privateKey,
          },
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        })
        return answer(200, result)
      }
      return answer(404, { code: 'NOT_FOUND' })
    },
  })
  cleanups.push(() => void server.stop(true))
  return { origin: `http://127.0.0.1:${server.port}`, runs, keyring: () => keyring, seed }
}

async function machine(options: { now?: () => number } = {}) {
  const seed = Buffer.alloc(32, 11)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const dir = mkdtempSync(join(tmpdir(), 'adea-direct-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const keyringInput = { pairing, identity, statePath: join(dir, 'direct-keyring.json') }
  const host = await startStandInHost(seed, identity, pairing)
  // Keyring changes run one at a time, and forwards wait for them.
  let chain: Promise<unknown> = Promise.resolve()
  const queue = <T>(step: () => Promise<T>): Promise<T> => {
    const next = chain.then(step)
    chain = next.catch(() => undefined)
    return next
  }
  const log: string[] = []
  const state = createDirectPairing({
    responder: () => ({
      workspaceId: pairing.controlPlaneWorkspaceId,
      primaryDeviceId: pairing.relay.primaryDeviceId,
      primarySigningPublicKey: pairing.relay.primarySigningPublicKey,
    }),
    approve: (hello) => queue(() => approveDirectSession(keyringInput, hello)),
    log: (line) => log.push(line),
    ...(options.now ? { now: options.now } : {}),
  })
  const handler = createDirectListenerHandler({
    pairing: state,
    host: () => ({ hostOrigin: host.origin, ready: () => true, recheck: () => undefined }),
    keyring: () => readDirectKeyring(keyringInput),
    contentKeyWraps: (recipientKeyId) =>
      queue(async () =>
        directContentKeyWraps({
          identity,
          keyring: await readDirectKeyring(keyringInput),
          statePath: directContentKeyStatePath(keyringInput.statePath),
          recipientKeyId,
        })
      ),
    barrier: () => chain,
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, srv) => handler(request, srv.requestIP(request)?.address ?? 'unknown'),
  })
  cleanups.push(() => void server.stop(true))
  return {
    pairing,
    keyringInput,
    host,
    state,
    log,
    queue,
    identity,
    address: `127.0.0.1:${server.port}`,
  }
}

describe('direct pairing codes', () => {
  test('are ten Crockford symbols, typed in any case and with I, L and O read as digits', () => {
    const code = generateDirectPairCode(() => Uint8Array.from([0, 1, 2, 31, 32, 255, 8, 9, 10, 11]))
    expect(code).toBe('012Z0-Z89AB')
    expect(new TextDecoder().decode(canonicalDirectPairCode(' 0123z 0z89a ')!)).toBe('0123Z0Z89A')
    expect(new TextDecoder().decode(canonicalDirectPairCode('OI23Z-OZ89A')!)).toBe('0123Z0Z89A')
    expect(canonicalDirectPairCode('0123Z-0Z89')).toBeNull()
    expect(canonicalDirectPairCode('0123U-0Z89A')).toBeNull()
  })

  test('travel with their addresses in an invite, and nothing malformed parses', () => {
    const invite = { code: 'ABCDE-FGHJK', addresses: ['100.101.1.2:3290', '192.168.1.4:3290'] }
    expect(parseDirectPairInvite(formatDirectPairInvite(invite))).toEqual(invite)
    expect(parseDirectPairInvite('adea-pair:ABCDE-FGHJK@evil host:1')).toBeNull()
    expect(parseDirectPairInvite('adea-pair:ABCDE@100.1.1.1:3290')).toBeNull()
    expect(parseDirectPairInvite('adea-pair:ABCDE-FGHJK@100.1.1.1:99999')).toBeNull()
  })
})

describe('listen scope', () => {
  const v4 = (address: string) => ({ address, family: 'IPv4', internal: false })
  const interfaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    docker0: [v4('172.17.0.1')],
    en0: [v4('192.168.1.20')],
    eth1: [v4('203.0.113.7')],
    tailscale0: [v4('100.88.1.2')],
  } as unknown as Parameters<typeof directListenAddresses>[1]

  test('binds the Tailscale address by default, the LAN one when asked, and all only by name', () => {
    expect(directListenAddresses('tailscale', interfaces)).toEqual({
      hostname: '100.88.1.2',
      advertised: ['100.88.1.2'],
      exposesPublic: false,
    })
    // A container bridge sorts first but is never the LAN.
    expect(directListenAddresses('lan', interfaces).hostname).toBe('192.168.1.20')
    // All binds everything, invites with LAN and Tailscale addresses only (no container
    // bridge), and says so.
    expect(directListenAddresses('all', interfaces)).toEqual({
      hostname: '0.0.0.0',
      advertised: ['192.168.1.20', '100.88.1.2'],
      exposesPublic: true,
    })
  })

  test('on macOS the address must be one the tailscale command reports', () => {
    // Tailscale and Cloudflare WARP both use utun interfaces and 100.64.0.0/10 addresses.
    const mac = {
      en0: [v4('192.168.1.20')],
      utun3: [v4('100.96.0.7')],
      utun5: [v4('100.88.1.2')],
    } as unknown as typeof interfaces
    expect(directListenAddresses('tailscale', mac, ['100.88.1.2']).hostname).toBe('100.88.1.2')
    expect(() => directListenAddresses('tailscale', mac)).toThrow(/could not confirm/)
    expect(directListenAddresses('all', mac, ['100.88.1.2']).advertised).toEqual([
      '192.168.1.20',
      '100.88.1.2',
    ])
  })

  test('takes 100.64.0.0/10 only on Tailscale’s own interface, and never guesses between two', () => {
    // Carrier-grade NAT hands out the same range on an ordinary interface.
    const cgnat = { eth0: [v4('100.70.3.4')] } as unknown as typeof interfaces
    expect(() => directListenAddresses('tailscale', cgnat)).toThrow(/no Tailscale address/)
    const two = {
      utun3: [v4('100.70.3.4')],
      utun4: [v4('100.80.1.1')],
    } as unknown as typeof interfaces
    expect(() => directListenAddresses('tailscale', two, ['100.70.3.4', '100.80.1.1'])).toThrow(
      /more than one/
    )
  })

  test('refuses a scope this machine has no address for', () => {
    expect(() => directListenAddresses('tailscale', { lo: interfaces!.lo! })).toThrow(/Tailscale/)
    expect(isTailscaleAddress('100.63.0.1')).toBe(false)
    expect(isTailscaleAddress('100.127.255.255')).toBe(true)
    expect(isLanAddress('172.32.0.1')).toBe(false)
    expect(isLanAddress('172.31.0.1')).toBe(true)
  })
})

describe('direct pairing on loopback', () => {
  test('pairs with the code, then runs sealed commands through the listener', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Test Mac',
    })
    expect(paired.record.workspaceId).toBe(m.pairing.controlPlaneWorkspaceId)
    expect(paired.machineFingerprint).toBe(
      await piRelayKeyFingerprint(m.pairing.relay.primarySigningPublicKey)
    )
    const sessions = await directKeyringSessions(
      m.keyringInput,
      await readDirectKeyring(m.keyringInput)
    )
    expect(sessions.map((session) => session.fingerprint)).toEqual([paired.sessionFingerprint])

    const session = await openDirectMachineSession(paired.record)
    const answer = await session.call({ method: 'GET', path: '/v1/health' })
    expect(answer.status).toBe(200)
    expect(answer.body).toEqual({ ran: '/v1/health' })
    expect(m.host.runs).toEqual(['GET /v1/health'])
    expect(m.log.join('\n')).not.toContain(code)
  })

  test('a used code pairs nothing more', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    await pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'First',
    })
    const again = pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Second',
    })
    await expect(again).rejects.toMatchObject({
      code: 'DIRECT_PAIR_REFUSED',
      detail: 'DIRECT_PAIR_CLOSED',
    })
  })

  test('a wrong code fails on the client before it confirms, and burns the code after five runs', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    const wrong = code.startsWith('A') ? 'BBBBB-BBBBB' : 'AAAAA-AAAAA'
    const guess = () =>
      pairDirectMachine({ dialable: loopback, addresses: [m.address], code: wrong, label: 'Guess' })
    for (let attempt = 1; attempt <= DIRECT_PAIR_ATTEMPTS_PER_NETWORK; attempt += 1) {
      const result = guess()
      await expect(result).rejects.toBeInstanceOf(DirectPairError)
      await expect(result).rejects.toMatchObject({ code: 'DIRECT_PAIR_WRONG_CODE' })
    }
    // One network cannot spend the rest of the code's attempts.
    await expect(guess()).rejects.toMatchObject({ detail: 'DIRECT_PAIR_ATTEMPTS_USED' })
    expect(m.state.open()).toBe(true)
    // Bad shares from other networks spend the rest, and the code burns.
    const key = async () => (await generateRelaySigningKeyPair('session')).publicKey
    const peers = ['10.0.1.5', '10.0.2.5', '10.0.3.5']
    expect(peers.length).toBe(DIRECT_PAIR_CODE_ATTEMPTS - DIRECT_PAIR_ATTEMPTS_PER_NETWORK)
    for (const peer of peers) {
      const hello = m.state.hello(
        {
          nonce: 'A'.repeat(43),
          label: 'Guess',
          signingPublicKey: await key(),
          encryptionPublicKey: await key(),
        },
        peer
      )
      const { runId } = hello.body as { runId: string }
      expect(m.state.share({ runId, share: 'A'.repeat(43) }, peer).status).toBe(400)
    }
    expect(m.state.open()).toBe(false)
    // Even the right code no longer pairs.
    const right = pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Late',
    })
    await expect(right).rejects.toMatchObject({ detail: 'DIRECT_PAIR_CLOSED' })
    expect(
      await directKeyringSessions(m.keyringInput, await readDirectKeyring(m.keyringInput))
    ).toEqual([])
    expect(m.log.some((line) => line.includes('burned'))).toBe(true)
  })

  test('a listener that swaps the machine key cannot finish a run, even with the code', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    const other = await generateRelaySigningKeyPair('device')
    // An on-path party rewrites the welcome to its own key: CI then differs on the two sides.
    const tampering: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init)
      if (!String(input).endsWith(DIRECT_PAIR_HELLO_PATH)) return response
      const body = (await response.json()) as Record<string, unknown>
      return new Response(JSON.stringify({ ...body, primarySigningPublicKey: other.publicKey }), {
        status: response.status,
      })
    }) as typeof fetch
    const result = pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Victim',
      fetchImpl: tampering,
    })
    await expect(result).rejects.toMatchObject({ code: 'DIRECT_PAIR_WRONG_CODE' })
    expect(
      await directKeyringSessions(m.keyringInput, await readDirectKeyring(m.keyringInput))
    ).toEqual([])
  })

  test('the code expires', async () => {
    let at = 1_000_000
    const m = await machine({ now: () => at })
    const { code } = m.state.issueCode()
    at += DIRECT_PAIR_CODE_TTL_MS
    const late = pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Late',
    })
    await expect(late).rejects.toMatchObject({ detail: 'DIRECT_PAIR_CLOSED' })
  })

  test('revoking a session refuses its next command, and the client learns it is revoked', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Laptop',
    })
    const session = await openDirectMachineSession(paired.record)
    expect((await session.call({ method: 'GET', path: '/v1/a' })).status).toBe(200)

    const { revoked } = await m.queue(() =>
      revokeDirectSessions(m.keyringInput, new Set([paired.sessionFingerprint]))
    )
    expect(revoked).toEqual([paired.sessionFingerprint])
    // A fresh client (its keyring cache empty) learns from the signed keyring that it is revoked.
    const fresh = await openDirectMachineSession(paired.record)
    await expect(fresh.call({ method: 'GET', path: '/v1/b' })).rejects.toMatchObject({
      code: 'DIRECT_PAIR_KEYRING_INVALID',
    })
    // The old one, still holding its cached keyring, is refused by the host.
    await expect(session.call({ method: 'GET', path: '/v1/c' })).rejects.toMatchObject({
      status: 401,
    })
    expect(m.host.runs).toEqual(['GET /v1/a'])
    // A revoked key is never listed again.
    await expect(approveDirectSession(m.keyringInput, paired.record as never)).rejects.toThrow()
  })

  test('keeps this machine’s own loopback keys in every revision', async () => {
    const m = await machine()
    const first = await readDirectKeyring(m.keyringInput)
    expect(first.revision).toBe(3)
    expect(first.entries).toHaveLength(2)
    const { code } = m.state.issueCode()
    await pairDirectMachine({
      dialable: loopback,
      addresses: [m.address],
      code,
      label: 'Laptop',
    })
    const after = await readDirectKeyring(m.keyringInput)
    expect(after.revision).toBe(4)
    expect(after.entries.slice(0, 2).map((entry) => entry.senderKeyId)).toEqual(
      first.entries.map((entry) => entry.senderKeyId)
    )
  })

  test('a lost keyring is not signed again from the start, even when its floor is damaged too', async () => {
    const m = await machine()
    await readDirectKeyring(m.keyringInput)
    const floor = `${m.keyringInput.statePath}.floor`
    const signed = readFileSync(floor, 'utf8')
    // The keyring itself verifies, so a damaged floor alone locks nobody out.
    writeFileSync(floor, '')
    expect((await readDirectKeyring(m.keyringInput)).revision).toBe(3)
    // Starting over would forget which paired sessions were revoked.
    rmSync(m.keyringInput.statePath)
    rmSync(`${m.keyringInput.statePath}.bak`, { force: true })
    for (const damaged of [signed, '', 'garbage', '0']) {
      writeFileSync(floor, damaged)
      await expect(readDirectKeyring(m.keyringInput)).rejects.toMatchObject({
        code: 'DIRECT_KEYRING_INVALID',
      })
    }
    expect(existsSync(m.keyringInput.statePath)).toBe(false)
  })

  test('a paired session seals under the machine content key, and a revocation starts a new version', async () => {
    const m = await machine()
    const pair = async (label: string) =>
      pairDirectMachine({
        dialable: loopback,
        addresses: [m.address],
        code: m.state.issueCode().code,
        label,
      })
    const first = await pair('Laptop')
    const session = await openDirectMachineSession(first.record)
    // The machine opens what the session sealed with the key it derives from its own root.
    const sealed = await session.content.sealField('message-1', 'prompt', 'hello machine')
    const workspaceId = m.pairing.controlPlaneWorkspaceId
    const machineKey = await deriveContentKey(
      Buffer.from(m.identity.contentKeySeed, 'base64url'),
      workspaceId,
      sealed.ckv
    )
    expect(
      await openContent(
        machineKey,
        { workspaceId, messageId: 'message-1', field: 'prompt' },
        sealed
      )
    ).toBe('hello machine')
    expect(sealed.ckv).toBe(1)

    const second = await pair('Phone')
    await m.queue(() => revokeDirectSessions(m.keyringInput, new Set([first.sessionFingerprint])))
    // A revoked or unknown key reads no wraps; a well-formed id is needed to ask at all.
    const at = (keyId: string) => fetch(`http://${m.address}${DIRECT_CONTENT_KEYS_PATH}${keyId}`)
    const revoked = await openDirectMachineSession(first.record)
    await expect(revoked.content.sealField('message-3', 'prompt', 'late')).rejects.toThrow(
      'RELAY_CONTENT_KEY_UNAVAILABLE'
    )
    expect((await at('spk_' + '0'.repeat(32))).status).toBe(200)
    expect(await (await at('spk_' + '0'.repeat(32))).json()).toEqual({ wraps: [] })
    expect((await at('dpk_nope')).status).toBe(404)
    // The session still approved gets the version the revoked one never received.
    const kept = await openDirectMachineSession(second.record)
    expect((await kept.content.sealField('message-2', 'prompt', 'after')).ckv).toBe(2)
  })

  test('only the six routes answer, bodies are capped, and pairing is closed without a code', async () => {
    const m = await machine()
    const at = (path: string, init?: RequestInit) => fetch(`http://${m.address}${path}`, init)
    expect((await at('/v1/dev/ops', { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await at('/v1/relay/keyring', { method: 'PUT', body: '{}' })).status).toBe(405)
    expect((await at(DIRECT_PAIR_HELLO_PATH, { method: 'POST', body: '{}' })).status).toBe(404)
    m.state.issueCode()
    const big = await at(DIRECT_PAIR_HELLO_PATH, { method: 'POST', body: 'x'.repeat(5_000) })
    expect(big.status).toBe(413)
    expect((await at(DIRECT_PAIR_HELLO_PATH, { method: 'POST', body: '{"nonce":1}' })).status).toBe(
      400
    )
  })
})

describe('adea serve --listen', () => {
  async function service(local = true) {
    const seed = Buffer.alloc(32, 13)
    const identity = derivePiDeviceIdentity(seed)
    const derived = deriveLocalPiDevicePairing(seed, identity)
    const pairing = local
      ? derived
      : { ...derived, assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_X' }
    const standIn = await startStandInHost(seed, identity, derived)
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-direct-serve-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
    const log: string[] = []
    const started = startDirectService({
      dataDir,
      scope: 'tailscale',
      host: () => ({
        workspaceId: pairing.controlPlaneWorkspaceId,
        hostOrigin: standIn.origin,
        pairing,
        identity,
        ready: () => true,
        recheck: () => undefined,
      }),
      log: (line) => log.push(line),
      // Loopback in place of the Tailscale address.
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
          stop: () => void server.stop(true),
        }
      },
      setTimer: () => undefined,
      clearTimer: () => undefined,
    })
    cleanups.push(() => started.stop())
    return { dataDir, log, started, standIn }
  }

  test('issues a code for adea pair, pairs, lists the session and revokes it', async () => {
    const { dataDir, log, started, standIn } = await service()
    expect(log[0]).toContain('listening for direct pairing on 127.0.0.1:')
    const requestId = requestDirectPairCode(dataDir)
    await started.poll()
    const issued = takeDirectPairCode(dataDir, requestId)!
    expect(issued.routes).toEqual([...started.routes])
    expect(log.join('\n')).not.toContain(issued.code)

    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.routes,
      code: issued.code,
      label: 'Laptop',
    })
    await started.poll()
    expect(readApprovedRelaySessions(dataDir)).toMatchObject([
      { fingerprint: paired.sessionFingerprint, kind: 'session', access: 'commands' },
    ])
    const session = await openDirectMachineSession(paired.record)
    expect((await session.call({ method: 'GET', path: '/v1/x' })).status).toBe(200)

    expect(requestRelayRevocation(dataDir, paired.sessionFingerprint)).toBe(true)
    await started.poll()
    expect(readApprovedRelaySessions(dataDir)[0]?.revokedAt).toBeString()
    await expect(session.call({ method: 'GET', path: '/v1/y' })).rejects.toMatchObject({
      status: 401,
    })
    expect(standIn.runs).toEqual(['GET /v1/x'])
  })

  test('a signed-in machine without headless Dev issues no direct pairing code', async () => {
    const { dataDir, log, started } = await service(false)
    const requestId = requestDirectPairCode(dataDir)
    await started.poll()
    expect(takeDirectPairCode(dataDir, requestId)).toBeUndefined()
    expect(log.at(-1)).toContain('an enabled headless Dev Runtime')
    const at = await fetch(`http://${started.routes[0]}/v1/relay/envelopes`, {
      method: 'POST',
      body: '{}',
    })
    expect(at.status).toBe(503)
  })
})

describe('hardening', () => {
  test('a key has one spelling: set trailing bits are refused', async () => {
    const key = (await generateRelaySigningKeyPair('session')).publicKey
    const other = (await generateRelaySigningKeyPair('session')).publicKey
    const hello = {
      nonce: 'A'.repeat(42) + 'A',
      label: 'Mac',
      signingPublicKey: key,
      encryptionPublicKey: other,
    }
    expect(parseDirectPairHello(hello)).not.toBeNull()
    const last = key.at(-1)!
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    // The final symbol of 32 bytes carries 2 data bits; any of its low 4 bits set is non-canonical.
    const respelled = key.slice(0, -1) + alphabet[alphabet.indexOf(last) | 1]
    expect(parseDirectPairHello({ ...hello, signingPublicKey: respelled })).toBeNull()
  })

  test('an invite may not point at this machine or a link-local address', async () => {
    for (const address of [
      '127.0.0.1:3290',
      'localhost:3290',
      '0.0.0.0:3290',
      '169.254.1.1:3290',
      '[::1]:3290',
      // Spellings the URL parser turns into this machine or a link-local address.
      '127.1:3290',
      '0177.0.0.1:3290',
      '2130706433:3290',
      '0x7f000001:3290',
      '0:3290',
      '[0:0:0:0:0:0:0:1]:3290',
      '[::0:1]:3290',
      '[::ffff:7f00:1]:3290',
      '[::ffff:127.0.0.1]:3290',
      '0xa9fea9fe:3290',
      '[fe80::1]:3290',
      // Names are refused outright: an invite carries the addresses a listener advertised.
      'nas.tail1234.ts.net:3290',
    ])
      expect(parseDirectPairInvite(`adea-pair:ABCDE-FGHJK@${address}`)).toBeNull()
    await expect(
      pairDirectMachine({ addresses: ['127.0.0.1:3290'], code: 'ABCDE-FGHJK', label: 'Mac' })
    ).rejects.toMatchObject({ code: 'DIRECT_PAIR_ADDRESS_INVALID' })
    for (const address of ['100.88.1.2:3290', '192.168.1.4:3290', '[fd7a:115c:a1e0::2]:3290'])
      expect(parseDirectPairInvite(`adea-pair:ABCDE-FGHJK@${address}`)).not.toBeNull()
  })

  test('limits that one machine could dodge with more addresses key on its network', () => {
    expect(peerNetwork('192.168.1.20')).toBe('192.168.1.0/24')
    expect(peerNetwork('::ffff:192.168.1.77')).toBe('192.168.1.0/24')
    expect(peerNetwork('fd7a:115c:a1e0::2')).toBe('fd7a:115c:a1e0:0::/64')
    expect(peerNetwork('fd7a:115c:a1e0:0000:ffff::9')).toBe('fd7a:115c:a1e0:0::/64')
    expect(peerNetwork('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
  })

  test('carrier-grade NAT that Tailscale does not confirm counts as public', () => {
    const v4 = (address: string) => ({ address, family: 'IPv4', internal: false })
    const cellular = {
      en0: [v4('192.168.1.20')],
      pdp_ip0: [v4('100.72.9.9')],
    } as unknown as Parameters<typeof directListenAddresses>[1]
    expect(directListenAddresses('all', cellular, ['100.88.1.2'])).toEqual({
      hostname: '0.0.0.0',
      advertised: ['192.168.1.20'],
      exposesPublic: true,
    })
  })

  test('a request from a web page is refused before any route runs', async () => {
    const m = await machine()
    m.state.issueCode()
    const handler = createDirectListenerHandler({
      pairing: m.state,
      host: () => ({ hostOrigin: m.host.origin, ready: () => true, recheck: () => undefined }),
      keyring: () => readDirectKeyring(m.keyringInput),
      barrier: async () => undefined,
    })
    for (const path of [DIRECT_PAIR_HELLO_PATH, DIRECT_KEYRING_PATH]) {
      const answer = await handler(
        new Request(`http://x${path}`, {
          method: path === DIRECT_KEYRING_PATH ? 'GET' : 'POST',
          headers: { origin: 'http://rebound.example' },
          body: path === DIRECT_KEYRING_PATH ? undefined : '{}',
        }),
        '192.168.1.9'
      )
      expect(answer.status).toBe(403)
    }
  })

  test('peers that stall their uploads cannot starve other addresses', async () => {
    const m = await machine()
    m.state.issueCode()
    const handler = createDirectListenerHandler({
      pairing: m.state,
      host: () => ({ hostOrigin: m.host.origin, ready: () => true, recheck: () => undefined }),
      keyring: () => readDirectKeyring(m.keyringInput),
      barrier: async () => undefined,
    })
    // The seconds an upload may stay quiet pass on a fake clock.
    jest.useFakeTimers()
    cleanups.push(() => jest.useRealTimers())
    // Each stalling request sends 1 MiB and then nothing.
    const stalled: Array<ReadableStreamDefaultController<Uint8Array>> = []
    const stall = (address: string) =>
      handler(
        new Request('http://x/v1/relay/envelopes', {
          method: 'POST',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024))
              stalled.push(controller)
            },
          }),
          // @ts-expect-error Bun needs duplex for a streamed body.
          duplex: 'half',
        }),
        address
      )
    const held = ['a', 'a', 'a', 'a', 'b', 'b', 'b', 'b'].map(stall)
    await jest.advanceTimersByTimeAsync(50)
    // A small envelope and a hello from a third address are still read at once.
    const envelope = await handler(
      new Request('http://x/v1/relay/envelopes', { method: 'POST', body: '{}' }),
      'c'
    )
    expect(envelope.status).not.toBe(413)
    expect(envelope.status).not.toBe(503)
    const hello = await handler(
      new Request(`http://x${DIRECT_PAIR_HELLO_PATH}`, { method: 'POST', body: '{"nonce":1}' }),
      'c'
    )
    expect(hello.status).toBe(400)
    // The stalled uploads are dropped once they go quiet, not answered as too large.
    await jest.advanceTimersByTimeAsync(2_000)
    const answers = await Promise.all(held)
    for (const answer of answers) expect([400, 503]).toContain(answer.status)
    for (const controller of stalled) {
      try {
        controller.close()
      } catch {
        // the listener already cancelled this upload
      }
    }
  }, 10_000)

  test('hellos alone cannot hold every run slot: the oldest gives way, one per address', async () => {
    const m = await machine()
    m.state.issueCode()
    const key = async () => (await generateRelaySigningKeyPair('session')).publicKey
    const hello = async () => ({
      nonce: 'A'.repeat(43),
      label: 'Mac',
      signingPublicKey: await key(),
      encryptionPublicKey: await key(),
    })
    const ids: string[] = []
    for (const peer of ['a', 'b', 'c', 'd', 'e']) {
      const answer = m.state.hello(await hello(), peer)
      expect(answer.status).toBe(200)
      ids.push((answer.body as { runId: string }).runId)
    }
    // The first run was evicted for the fifth; the rest still share.
    expect(m.state.share({ runId: ids[0], share: 'A'.repeat(43) }, 'a').status).toBe(404)
    // A run belongs to the address that started it.
    expect(m.state.share({ runId: ids[1], share: 'A'.repeat(43) }, 'z').status).toBe(404)
    // A second hello from one address replaces its waiting run.
    m.state.hello(await hello(), 'b')
    expect(m.state.share({ runId: ids[1], share: 'A'.repeat(43) }, 'b').status).toBe(404)
  })

  test('nothing is forwarded while the host holds a newer keyring than the file', async () => {
    const m = await machine()
    const refusedAt: number[] = []
    let forwarded = 0
    const handler = createDirectListenerHandler({
      pairing: m.state,
      host: () => ({
        hostOrigin: 'http://127.0.0.1:9',
        ready: () => true,
        recheck: () => undefined,
      }),
      keyring: () => readDirectKeyring(m.keyringInput),
      barrier: async () => undefined,
      onKeyringRefused: (revision) => refusedAt.push(revision),
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/v1/relay/keyring'))
          return new Response('{"code":"RELAY_KEYRING_STALE"}', { status: 400 })
        forwarded += 1
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
    })
    const answer = await handler(
      new Request('http://x/v1/relay/envelopes', { method: 'POST', body: '{}' }),
      'peer'
    )
    expect(answer.status).toBe(503)
    expect(forwarded).toBe(0)
    expect(refusedAt).toEqual([3])
  })

  test('a damaged keyring file loses no paired session and brings back no revoked one', async () => {
    const m = await machine()
    const path = m.keyringInput.statePath
    const pair = async (label: string) => {
      const { code } = m.state.issueCode()
      await pairDirectMachine({ dialable: loopback, addresses: [m.address], code, label })
    }
    await pair('Mac')
    await pair('Phone')
    const older = readFileSync(path, 'utf8')
    const [gone, kept] = await directKeyringSessions(
      m.keyringInput,
      await readDirectKeyring(m.keyringInput)
    )
    const { keyring: newest } = await revokeDirectSessions(
      m.keyringInput,
      new Set([gone!.fingerprint])
    )
    // Cut off, emptied, replaced by an older copy, or gone: the newest revision is what is read.
    for (const damaged of [JSON.stringify(newest).slice(0, 200), '', older, undefined]) {
      if (damaged === undefined) rmSync(path)
      else writeFileSync(path, damaged)
      expect(await readDirectKeyring(m.keyringInput)).toEqual(newest)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(newest)
    }
    const sessions = await directKeyringSessions(
      m.keyringInput,
      await readDirectKeyring(m.keyringInput)
    )
    expect(
      sessions.map(({ fingerprint, revokedAt }) => [fingerprint, revokedAt !== undefined])
    ).toEqual([
      [gone!.fingerprint, true],
      [kept!.fingerprint, false],
    ])
  })

  test('a last good copy older than the newest revision is refused, as is one no floor vouches for', async () => {
    const m = await machine()
    const path = m.keyringInput.statePath
    const older = JSON.stringify(await readDirectKeyring(m.keyringInput))
    const { code } = m.state.issueCode()
    await pairDirectMachine({ dialable: loopback, addresses: [m.address], code, label: 'Mac' })
    const newest = readFileSync(path, 'utf8')
    writeFileSync(path, 'damaged')
    writeFileSync(`${path}.bak`, older)
    await expect(readDirectKeyring(m.keyringInput)).rejects.toThrow('DIRECT_KEYRING_INVALID')
    writeFileSync(`${path}.bak`, newest)
    writeFileSync(`${path}.floor`, '')
    await expect(readDirectKeyring(m.keyringInput)).rejects.toThrow('DIRECT_KEYRING_INVALID')
    expect(readFileSync(path, 'utf8')).toBe('damaged')
  })

  test('a machine paired before copies were kept has one from its next read', async () => {
    const m = await machine()
    const keyring = await readDirectKeyring(m.keyringInput)
    rmSync(`${m.keyringInput.statePath}.bak`, { force: true })
    await readDirectKeyring(m.keyringInput)
    writeFileSync(m.keyringInput.statePath, '')
    expect(await readDirectKeyring(m.keyringInput)).toEqual(keyring)
  })

  test('a deleted or rolled-back keyring file is refused, not signed again from the start', async () => {
    const m = await machine()
    const { code } = m.state.issueCode()
    await pairDirectMachine({ dialable: loopback, addresses: [m.address], code, label: 'Mac' })
    const before = await readDirectKeyring(m.keyringInput)
    rmSync(m.keyringInput.statePath)
    rmSync(`${m.keyringInput.statePath}.bak`, { force: true })
    await expect(readDirectKeyring(m.keyringInput)).rejects.toThrow('DIRECT_KEYRING_INVALID')
    writeFileSync(m.keyringInput.statePath, JSON.stringify({ ...before, revision: 3 }))
    await expect(readDirectKeyring(m.keyringInput)).rejects.toThrow('DIRECT_KEYRING_INVALID')
  })

  test('a pair request adea pair gave up on issues no code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-direct-req-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const id = requestDirectPairCode(dir, () => 1_000)
    expect(readDirectPairRequest(dir, 15_000, () => 2_000)).toBe(id)
    expect(readDirectPairRequest(dir, 15_000, () => 20_000)).toBeUndefined()
  })
})

describe('machines this app paired directly', () => {
  const scope = {
    accountId: 'local',
    workspaceId: 'local',
    runtimeNodeId: 'node-1',
  } as unknown as DevCommand['scope']

  /** The store and its operations, dialling the loopback machine an invite names as a LAN one. */
  async function app(m: Awaited<ReturnType<typeof machine>>) {
    const dir = mkdtempSync(join(tmpdir(), 'adea-direct-app-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const key = Buffer.alloc(32, 7)
    const lan = (address: string) => address.replace(/^192\.168\.1\.4:/, '127.0.0.1:')
    const direct = createDirectMachines({
      path: join(dir, 'pi-device', 'direct-machines.json'),
      key: () => key,
      label: () => 'Studio',
      pair: (input) =>
        pairDirectMachine({ ...input, addresses: input.addresses.map(lan), dialable: loopback }),
    })
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerDirectMachinesRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => {
          providers.set(operation, handler as (command: DevCommand) => Promise<unknown>)
        },
      },
      scope,
      direct,
    })
    const call = async (operation: string, body: Record<string, unknown>) => {
      try {
        return {
          ok: true as const,
          value: (await providers.get(operation)!({ scope, body } as DevCommand)) as any,
        }
      } catch (error) {
        return { ok: false as const, error: error as { code: string; message: string } }
      }
    }
    const invite = (code: string) => `adea-pair:${code}@192.168.1.4:${m.address.split(':')[1]}`
    return { dir, key, direct, providers, call, invite }
  }

  test('pairs from the invite line, lists, checks, notices a revocation and removes', async () => {
    const m = await machine()
    const a = await app(m)
    expect([...a.providers.keys()].toSorted()).toEqual([
      'dev.machine.directCheck',
      'dev.machine.directList',
      'dev.machine.directPair',
      'dev.machine.directRemove',
      'dev.machine.directUse',
      // Nearby machines on the LAN (adea#331) are listed beside the direct pairings.
      'dev.machine.nearby',
    ])
    const { code } = m.state.issueCode()
    const paired = await a.call('dev.machine.directPair', {
      invite: a.invite(code),
      name: 'studio',
    })
    expect(paired.ok).toBe(true)
    const machineSummary = decodeDirectMachine(paired.ok ? paired.value : undefined)
    expect(machineSummary).toMatchObject({ name: 'studio', state: 'reachable' })
    expect(machineSummary.machineCode).toBe(
      await piRelayKeyFingerprint(m.pairing.relay.primarySigningPublicKey)
    )
    // The machine's log names this app by its computer name.
    expect(m.log.some((line) => line.includes('paired "Studio" directly'))).toBe(true)

    // The file on disk holds no key in the clear, and opens only with the device's key.
    const file = readFileSync(join(a.dir, 'pi-device', 'direct-machines.json'), 'utf8')
    expect(file).not.toContain('signingSeed')
    expect(file).not.toContain(m.pairing.relay.primarySigningPublicKey)
    const listed = await a.call('dev.machine.directList', {})
    expect(listed.ok && listed.value.items.map((item: { id: string }) => item.id)).toEqual([
      machineSummary.id,
    ])
    const wrongKey = createDirectMachines({
      path: join(a.dir, 'pi-device', 'direct-machines.json'),
      key: () => Buffer.alloc(32, 8),
    })
    expect(() => wrongKey.list()).toThrow(/cannot be read/)
    // A store that cannot be read never reads as "run locally".
    expect(wrongKey.chosen()).toEqual({ kind: 'unavailable' })

    expect(await a.call('dev.machine.directCheck', { id: machineSummary.id })).toMatchObject({
      ok: true,
      value: { state: 'reachable' },
    })
    await m.queue(() => revokeDirectSessions(m.keyringInput, new Set([machineSummary.sessionCode])))
    expect(await a.call('dev.machine.directCheck', { id: machineSummary.id })).toMatchObject({
      ok: true,
      value: { state: 'revoked' },
    })

    expect(await a.call('dev.machine.directRemove', { id: machineSummary.id })).toMatchObject({
      ok: true,
    })
    expect(await a.call('dev.machine.directList', {})).toMatchObject({
      ok: true,
      value: { items: [] },
    })
    expect(existsSync(join(a.dir, 'pi-device', 'direct-machines.json'))).toBe(false)
  })

  test('refuses a bad invite, a taken name and a wrong code with messages the window can show', async () => {
    const m = await machine()
    const a = await app(m)
    expect(
      await a.call('dev.machine.directPair', { invite: 'ABCDE-FGHJK', name: 'nas' })
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_state', message: expect.stringContaining('adea-pair:') },
    })
    const { code } = m.state.issueCode()
    const wrong = code.startsWith('A') ? 'BBBBB-BBBBB' : 'AAAAA-AAAAA'
    expect(
      await a.call('dev.machine.directPair', { invite: a.invite(wrong), name: 'nas' })
    ).toMatchObject({
      ok: false,
      error: { code: 'permission_denied', message: 'the code is wrong or has expired' },
    })
    expect(
      await a.call('dev.machine.directPair', { invite: a.invite(code), name: 'nas' })
    ).toMatchObject({
      ok: true,
    })
    const again = m.state.issueCode()
    expect(
      await a.call('dev.machine.directPair', { invite: a.invite(again.code), name: 'NAS' })
    ).toMatchObject({ ok: false, error: { code: 'name_collision' } })
    expect(await a.call('dev.machine.directCheck', { id: 'nope' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  test('runs turns on the machine the person chose, sealed under its content key, until it revokes', async () => {
    const m = await machine()
    const a = await app(m)
    const paired = await a.call('dev.machine.directPair', {
      invite: a.invite(m.state.issueCode().code),
      name: 'studio',
    })
    const id = paired.ok ? (paired.value.id as string) : ''
    expect(a.direct.chosen()).toEqual({ kind: 'local' })
    const used = await a.call('dev.machine.directUse', { id })
    expect(used).toMatchObject({ ok: true, value: { items: [{ id, runsAgents: true }] } })
    expect(a.direct.chosen()).toEqual({ kind: 'direct', id })

    const host = await openDirectHostSession(a.direct, id)
    expect(host.workspaceId).toBe(m.pairing.controlPlaneWorkspaceId)
    expect(host.principalId).toBe(m.pairing.relay.principalId)
    expect(host.deviceId).toBe(m.pairing.relay.primaryDeviceId)
    expect((await host.call({ method: 'GET', path: '/v1/turn' })).status).toBe(200)
    expect(m.host.runs).toContain('GET /v1/turn')
    const sealed = await host.content!.sealField('message-1', 'prompt', 'run this there')
    const machineKey = await deriveContentKey(
      Buffer.from(m.identity.contentKeySeed, 'base64url'),
      host.workspaceId,
      sealed.ckv
    )
    expect(
      await openContent(
        machineKey,
        { workspaceId: host.workspaceId, messageId: 'message-1', field: 'prompt' },
        sealed
      )
    ).toBe('run this there')

    // Back on this machine's own host, then the machine revokes the session: turns stop there and
    // never fall back to this machine's own host until the person picks it.
    expect(await a.call('dev.machine.directUse', {})).toMatchObject({ ok: true })
    expect(a.direct.chosen()).toEqual({ kind: 'local' })
    await a.call('dev.machine.directUse', { id })
    const summary = decodeDirectMachine(paired.ok ? paired.value : undefined)
    await m.queue(() => revokeDirectSessions(m.keyringInput, new Set([summary.sessionCode])))
    await expect(openDirectHostSession(a.direct, id)).rejects.toMatchObject({
      code: 'DIRECT_PAIR_KEYRING_INVALID',
    })
    await a.call('dev.machine.directCheck', { id })
    expect(a.direct.chosen()).toEqual({ kind: 'unavailable' })
    expect(a.direct.usable(id)).toBe(false)
    await expect(directLeadHost(a.direct).open(id)).rejects.toMatchObject({
      code: 'DIRECT_HOST_UNAVAILABLE',
    })
    expect(await a.call('dev.machine.directUse', { id })).toMatchObject({
      ok: false,
      error: { code: 'permission_denied' },
    })
    expect(await a.call('dev.machine.directUse', {})).toMatchObject({ ok: true })
    expect(a.direct.chosen()).toEqual({ kind: 'local' })
  })

  test('names this app on the machine by the computer name, in the characters a label allows', () => {
    expect(directPairLabel('Andrews-MacBook-Pro.local')).toBe('Andrews-MacBook-Pro')
    expect(directPairLabel('box/1:2')).toBe('box-1-2')
    expect(directPairLabel('')).toBe('ADEA')
  })
})

test('only a verified revocation makes direct machine status permanent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-direct-status-'))
  const valid = {} as AuthorizedSenderKeyring
  let result: AuthorizedSenderKeyring | Error = new DirectPairError('DIRECT_PAIR_KEYRING_INVALID')
  try {
    const direct = createDirectMachines({
      path: join(dir, 'paired.json'),
      key: () => Buffer.alloc(32, 7),
      pair: async ({ addresses }) => ({
        record: {
          addresses,
          workspaceId: 'fixture',
          primaryDeviceId: 'fixture-device',
          primarySigningPublicKey: 'fixture',
          revision: 1,
          signingSeed: 'fixture',
          encryptionPrivateKey: 'fixture',
        },
        keyring: valid,
        machineFingerprint: 'fixture-machine',
        sessionFingerprint: 'fixture-session',
      }),
      openSession: async (record) => ({
        keyring: async () => {
          if (result instanceof Error) throw result
          return result
        },
        routes: () => [...record.addresses],
        call: (() => {
          throw new Error('No fixture command must be called')
        }) as Awaited<ReturnType<typeof openDirectMachineSession>>['call'],
        lead: {} as Awaited<ReturnType<typeof openDirectMachineSession>>['lead'],
      }),
    })
    const paired = await direct.pair({
      invite: formatDirectPairInvite({
        code: generateDirectPairCode((length) => new Uint8Array(length)),
        addresses: ['192.168.1.4:8080'],
      }),
      name: 'fixture',
    })
    expect((await direct.check(paired.id)).state).toBe('unreachable')
    result = valid
    expect((await direct.check(paired.id)).state).toBe('reachable')
    result = new DirectPairSessionRevokedError()
    expect((await direct.check(paired.id)).state).toBe('revoked')
    result = valid
    expect((await direct.check(paired.id)).state).toBe('revoked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('control links (adea#313)', () => {
  /** An invite as a LAN machine would print it, dialled on loopback here. */
  const asLan = (issued: { code: string; addresses: readonly string[] }) =>
    formatDirectPairInvite({
      code: issued.code,
      addresses: issued.addresses.map((address) =>
        address.replace(/^127\.0\.0\.1:/, '192.168.1.4:')
      ),
    })
  const lan = (address: string) => address.replace(/^192\.168\.1\.4:/, '127.0.0.1:')
  /** One machine running `adea serve --listen` on loopback, with its own seed and grants. */
  async function node(fill: number, extra: Partial<Parameters<typeof startDirectService>[0]> = {}) {
    const seed = Buffer.alloc(32, fill)
    const identity = derivePiDeviceIdentity(seed)
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    const standIn = await startStandInHost(seed, identity, pairing)
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-links-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
    const log: string[] = []
    const grants = createControlGrantStore({ path: controlGrantsPath(dataDir) })
    const started = startDirectService({
      dataDir,
      scope: 'tailscale',
      grants,
      dialable: loopback,
      host: () => ({
        workspaceId: pairing.controlPlaneWorkspaceId,
        hostOrigin: standIn.origin,
        pairing,
        identity,
        ready: () => true,
        recheck: () => undefined,
      }),
      log: (line) => log.push(line),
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
      ...extra,
    })
    cleanups.push(() => started.stop())
    /** What `adea pair` does: ask serve for a code and take it. */
    const code = async (grant?: Parameters<typeof requestDirectPairCode>[2]) => {
      const requestId = requestDirectPairCode(dataDir, Date.now, grant)
      await started.poll()
      const issued = takeDirectPairCode(dataDir, requestId)!
      return { code: issued.code, addresses: issued.routes, expiresAt: issued.expiresAt }
    }
    return { dataDir, log, started, standIn, grants, pairing, identity, code }
  }

  test('a view code pairs a session that reads but cannot run work', async () => {
    const b = await node(21)
    const issued = await b.code({ access: 'view', direction: 'it-controls-this' })
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.addresses,
      code: issued.code,
      label: 'Laptop',
    })
    await b.started.poll()
    expect(readApprovedRelaySessions(b.dataDir)).toMatchObject([
      { fingerprint: paired.sessionFingerprint, access: 'content' },
    ])
    expect(b.grants.list()).toMatchObject([
      { peerLabel: 'Laptop', access: 'view', via: 'direct', peerCode: paired.sessionFingerprint },
    ])
    const session = await openDirectMachineSession(paired.record)
    await expect(session.call({ method: 'GET', path: '/v1/x' })).rejects.toMatchObject({
      status: 403,
    })
    expect(b.standIn.runs).toEqual([])
    expect(b.log.join('\n')).toContain('can read history on this machine but not run work')
  })

  test('revoking a grant revokes the key, and sessions paired before grants keep access', async () => {
    const b = await node(22)
    // A session paired before this machine kept grants.
    const issued = await b.code()
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.addresses,
      code: issued.code,
      label: 'Old Laptop',
    })
    // The store as it was before grants: no grants and no gate install time, so this upgrade
    // records it now, after the session was approved.
    writeFileSync(b.grants.path, '{"version":1,"grants":[],"migrated":[]}\n')
    await b.started.poll()
    const [carried] = b.grants.list()
    expect(carried).toMatchObject({
      migrated: true,
      access: 'full',
      peerCode: paired.sessionFingerprint,
    })
    const session = await openDirectMachineSession(paired.record)
    expect((await session.call({ method: 'GET', path: '/v1/a' })).status).toBe(200)

    // Revoked in the grant store (Settings): refused at once, and the key goes on the next round.
    b.grants.revoke(carried!.id)
    await expect(session.call({ method: 'GET', path: '/v1/b' })).rejects.toMatchObject({
      status: 403,
    })
    await b.started.poll()
    expect(readApprovedRelaySessions(b.dataDir)[0]?.revokedAt).toBeString()
    expect(b.standIn.runs).toEqual(['GET /v1/a'])
  })

  test('both ways: each direction is approved on the machine it controls', async () => {
    const asked: string[] = []
    const linked: string[] = []
    let bLinks: ReturnType<typeof createDirectMachines> | undefined
    const b = await node(23, {
      confirmReverse: async (offer) => {
        asked.push(`${offer.label} ${offer.code}`)
        return true
      },
      linkBack: async (offer) => {
        const result = await bLinks!.pairBack(offer)
        linked.push(result.name)
      },
    })
    const a = await node(24)
    const dir = mkdtempSync(join(tmpdir(), 'adea-links-app-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    bLinks = createDirectMachines({
      path: join(dir, 'b-links.json'),
      key: () => Buffer.alloc(32, 9),
      label: () => 'Server B',
      dialable: loopback,
    })
    // Machine A's app pairs to B and asks for both directions; its own serve issues the code.
    const aApp = createDirectMachines({
      path: join(dir, 'a-links.json'),
      key: () => Buffer.alloc(32, 8),
      label: () => 'Studio A',
      dialable: loopback,
      pair: (input) => pairDirectMachine({ ...input, addresses: input.addresses.map(lan) }),
      reverseInvite: () => a.code({ access: 'full', direction: 'both' }),
    })
    const issued = await b.code()
    const paired = await aApp.pair({
      invite: asLan(issued),
      name: 'b',
      direction: 'both',
    })
    expect(aApp.links()).toMatchObject([
      { id: paired.id, name: 'b', direction: 'both', reverse: 'offered' },
    ])
    // B's person approves the offer (here at once); B then pairs back with A's code.
    for (let i = 0; i < 100 && linked.length === 0; i += 1) await Bun.sleep(20)
    expect(asked).toEqual([`Studio A ${paired.sessionCode}`])
    expect(linked).toEqual(['Studio-A'])
    await a.started.poll()
    await b.started.poll()
    expect(a.grants.list()).toMatchObject([
      { peerLabel: 'Server B', direction: 'both', access: 'full', via: 'direct' },
    ])
    expect(b.grants.list()).toMatchObject([
      { peerLabel: 'Studio A', direction: 'both', access: 'full', via: 'direct' },
    ])
    // B now runs work on A through its own link.
    const back = await bLinks.session(bLinks.list()[0]!.id)
    expect((await back.call({ method: 'GET', path: '/v1/from-b' })).status).toBe(200)
    expect(a.standIn.runs).toEqual(['GET /v1/from-b'])
    // Nothing in the offer or the logs carries a code.
    expect(b.log.join('\n')).not.toContain(issued.code)
  })

  test('an offer is refused unless it comes, fresh and signed, from a session B still lets in', async () => {
    const b = await node(25, {
      confirmReverse: async () => true,
      linkBack: async () => undefined,
    })
    const issued = await b.code()
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.addresses,
      code: issued.code,
      label: 'Laptop',
    })
    const invite = {
      code: generateDirectPairCode((n) => new Uint8Array(n).fill(3)),
      addresses: ['127.0.0.1:9'],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    const body = await sealDirectReverseOffer({
      record: paired.record,
      keyring: paired.keyring,
      invite,
      label: 'Laptop',
    })
    const post = (value: unknown) =>
      fetch(`http://${issued.addresses[0]}${DIRECT_REVERSE_OFFER_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      }).then(async (response) => ({ status: response.status, body: await response.json() }))
    // Tampered: the envelope's signature no longer covers it, or the body is not an offer.
    const envelope = body.envelope as Record<string, unknown>
    expect(
      (await post({ ...body, envelope: { ...envelope, commandId: `cmd_${'0'.repeat(32)}` } }))
        .status
    ).toBe(400)
    expect((await post({ ...body, label: 'Other' })).status).toBe(400)
    // Sealed with the protocol's authenticated relay command: no hand-rolled offer crypto.
    expect(body.v).toBe(2)
    expect(envelope).toMatchObject({ payloadType: 'metadata_command', direction: 'command' })
    expect(JSON.stringify(body)).not.toContain(invite.code)
    // Stale.
    const stale = await sealDirectReverseOffer({
      record: paired.record,
      keyring: paired.keyring,
      invite,
      label: 'Laptop',
      now: () => new Date(Date.now() - 10 * 60_000),
    })
    expect((await post(stale)).body).toEqual({ code: 'DIRECT_REVERSE_OFFER_STALE' })
    // A copy of an offer B already took is never asked about again.
    const taken = await sealDirectReverseOffer({
      record: paired.record,
      keyring: paired.keyring,
      invite,
      label: 'Laptop',
    })
    expect((await post(taken)).status).toBe(202)
    expect((await post(taken)).body).toEqual({ code: 'DIRECT_REVERSE_OFFER_STALE' })
    // Revoked: B no longer lets that session in, so it offers nothing.
    b.grants.revokePeer(b.grants.list()[0]!.peerId, b.pairing.controlPlaneWorkspaceId)
    expect((await post(body)).body).toEqual({ code: 'CONTROL_GRANT_REVOKED' })
  })

  test('a two-way link with nothing listening here still pairs one way', async () => {
    const b = await node(26)
    const dir = mkdtempSync(join(tmpdir(), 'adea-links-app-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const app = createDirectMachines({
      path: join(dir, 'links.json'),
      key: () => Buffer.alloc(32, 8),
      dialable: loopback,
      pair: (input) => pairDirectMachine({ ...input, addresses: input.addresses.map(lan) }),
      reverseInvite: async () => undefined,
    })
    const issued = await b.code()
    await app.pair({ invite: asLan(issued), name: 'b', direction: 'both' })
    expect(app.links()).toMatchObject([{ direction: 'both', reverse: 'not_listening' }])
    // Only being controlled needs a listener here first: nothing is paired without one.
    const again = await b.code()
    await expect(
      app.pair({ invite: asLan(again), name: 'c', direction: 'it-controls-this' })
    ).rejects.toMatchObject({ code: 'refused' })
    expect(app.links()).toHaveLength(1)
  })

  test('the window lists grants from the app and from serve, and revokes through serve', async () => {
    const b = await node(27)
    const issued = await b.code()
    const paired = await pairDirectMachine({
      dialable: loopback,
      addresses: issued.addresses,
      code: issued.code,
      label: 'Laptop',
    })
    await b.started.poll()
    const appDir = mkdtempSync(join(tmpdir(), 'adea-links-app-'))
    cleanups.push(() => rmSync(appDir, { recursive: true, force: true }))
    createControlGrantStore({ path: controlGrantsPath(appDir) }).grant({
      peerId: 'device:other',
      peerLabel: 'Account Mac',
      workspaceId: 'ws',
      access: 'full',
      direction: 'it-controls-this',
      via: 'account',
    })
    const scope = {
      accountId: 'local',
      workspaceId: 'local',
      runtimeNodeId: 'n',
    } as unknown as DevCommand['scope']
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerControlLinksRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => {
          providers.set(operation, handler as (command: DevCommand) => Promise<unknown>)
        },
      },
      scope,
      grants: controlGrantSources({ dataDir: appDir, serveDataDir: b.dataDir, serveWaitMs: 0 }),
    })
    const call = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope, body } as DevCommand) as Promise<any>
    const listed = await call('dev.machine.grantList', {})
    expect(listed.items.map((grant: MachineControlGrant) => grant.peerLabel).toSorted()).toEqual([
      'Account Mac',
      'Laptop',
    ])
    for (const grant of listed.items) decodeMachineControlGrant(grant)
    const serveGrant = listed.items.find((grant: MachineControlGrant) => grant.via === 'direct')
    await call('dev.machine.grantRevoke', { id: serveGrant.id })
    // Serve applies it on its next round, to its keyring and its grant.
    await b.started.poll()
    expect(readApprovedRelaySessions(b.dataDir)[0]).toMatchObject({
      fingerprint: paired.sessionFingerprint,
      revokedAt: expect.any(String),
    })
    expect(b.grants.list()[0]?.revokedAt).toBeString()
    const own = listed.items.find((grant: MachineControlGrant) => grant.via === 'account')
    expect((await call('dev.machine.grantRevoke', { id: own.id })).revokedAt).toBeString()
    expect((await call('dev.machine.linkList', {})).items).toEqual([])
  })

  test('it controls this: the machine links back and drops this session', async () => {
    let bLinks: ReturnType<typeof createDirectMachines> | undefined
    const linked: string[] = []
    const b = await node(28, {
      confirmReverse: async () => true,
      linkBack: async (offer) => {
        linked.push((await bLinks!.pairBack(offer)).name)
      },
    })
    const a = await node(29)
    const dir = mkdtempSync(join(tmpdir(), 'adea-links-app-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    bLinks = createDirectMachines({
      path: join(dir, 'b-links.json'),
      key: () => Buffer.alloc(32, 9),
      label: () => 'Server B',
      dialable: loopback,
    })
    const aApp = createDirectMachines({
      path: join(dir, 'a-links.json'),
      key: () => Buffer.alloc(32, 8),
      label: () => 'Studio A',
      dialable: loopback,
      pair: (input) => pairDirectMachine({ ...input, addresses: input.addresses.map(lan) }),
      reverseInvite: () => a.code({ access: 'full', direction: 'both' }),
    })
    const issued = await b.code()
    const paired = await aApp.pair({
      invite: asLan(issued),
      name: 'b',
      direction: 'it-controls-this',
    })
    expect(aApp.links()).toMatchObject([{ direction: 'it-controls-this', reverse: 'offered' }])
    await expect(aApp.use(paired.id)).rejects.toMatchObject({ code: 'refused' })
    for (let i = 0; i < 100 && linked.length === 0; i += 1) await Bun.sleep(20)
    expect(linked).toEqual(['Studio-A'])
    // B no longer lets A in: its grant is revoked, and the key goes on B's next round.
    expect(b.grants.list()).toMatchObject([
      { peerLabel: 'Studio A', revokedAt: expect.any(String) },
    ])
    await b.started.poll()
    expect(readApprovedRelaySessions(b.dataDir)[0]?.revokedAt).toBeString()
    expect(a.grants.list()).toMatchObject([{ peerLabel: 'Server B', access: 'full' }])
  })
})

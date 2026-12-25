// Octy as a controller of its own (adea#313): its own key, its own grant on each machine, and the
// controlled machine's check of the Dev requests Octy sends.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateRelayEncryptionKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { decodeOctyMachineAccess, type DevCommand } from '../../../packages/types/src/dev-runtime'
import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_RELAY_SCHEMA_VERSION,
  PEER_DEV_REQUEST_PATH,
  type PeerDevRequest,
} from '../../../packages/types/src/peer-dev'
import {
  registerControlLinksRuntime,
  sshTargetAccess,
} from '../shell/src/dev-runtime/machines/control-register'
import {
  controlGrantsPath,
  createControlGrantStore,
  type ControlGrantStore,
  octyPeerId,
  type ControlGrant,
} from '../shell/src/pi-device/control-grants'
import { createDirectDevHandler, type PeerDevCaller } from '../shell/src/pi-device/direct-dev'
import { derivePiDeviceIdentity, deriveOctyIdentityKey } from '../shell/src/pi-device/identity'
import {
  createOctyGate,
  octyAccess,
  setOctyAccess,
  type OctyHost,
} from '../shell/src/pi-device/octy-gate'
import {
  certifyOctyKey,
  createOctyIdentityStore,
  octyIdentityPath,
  OctyIdentityError,
  signOctyDevRequest,
  verifyOctyDevRequest,
} from '../shell/src/pi-device/octy-identity'
import { isOctyDevEnvelope, isPeerDevEnvelope } from '../shell/src/pi-device/relay-client'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'adea-octy-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The workspace as envelopes name it, and as Settings (and Octy's grant) name it. */
const RELAY_WORKSPACE = 'wsp_relay'
const WORKSPACE = 'ws-octy'
const sealingKey = () => deriveOctyIdentityKey(Buffer.alloc(32, 9))

/** A machine of the workspace: its device key, as the keyring lists it. */
async function machine(fill: number, deviceId: string) {
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, fill))
  const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const entry: AuthorizedSenderKey = {
    senderKeyId: signing.keyId,
    kind: 'device',
    deviceId,
    principalId: 'user:1',
    signingPublicKey: signing.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt: '2026-12-01T00:00:00.000Z',
  }
  return { identity, signing, encryption, entry }
}

/** Octy on `host`: its key there and the certificate the host signed for it. */
async function octyOn(host: Awaited<ReturnType<typeof machine>>, dir = tempDir()) {
  const store = createOctyIdentityStore({ path: octyIdentityPath(dir), key: sealingKey })
  const octy = await store.signer(WORKSPACE)
  const cert = await certifyOctyKey({
    workspaceId: RELAY_WORKSPACE,
    deviceId: host.entry.deviceId!,
    octyPublicKey: octy.publicKey,
    device: host.signing,
  })
  return { store, octy, cert }
}

const listRequest: PeerDevRequest = { v: 1, operation: 'dev.session.list', body: {} }
const createRequest: PeerDevRequest = { v: 1, operation: 'dev.session.create', body: {} }

describe('Octy’s key', () => {
  test('is made once per workspace on the machine that runs Octy, sealed, and kept', async () => {
    const dir = tempDir()
    const store = createOctyIdentityStore({ path: octyIdentityPath(dir), key: sealingKey })
    const first = await store.signer(WORKSPACE)
    const again = await store.signer(WORKSPACE)
    expect(again.publicKey).toBe(first.publicKey)
    expect(first.keyId.startsWith('spk_')).toBe(true)
    expect((await store.signer('other')).publicKey).not.toBe(first.publicKey)
    // The file holds no seed in the clear, and opens with this machine's key only.
    const text = readFileSync(octyIdentityPath(dir), 'utf8')
    expect(text).not.toContain(WORKSPACE)
    const stranger = createOctyIdentityStore({
      path: octyIdentityPath(dir),
      key: () => deriveOctyIdentityKey(Buffer.alloc(32, 1)),
    })
    await expect(stranger.signer(WORKSPACE)).rejects.toBeInstanceOf(OctyIdentityError)
    // A damaged file is refused, never replaced by a new key.
    writeFileSync(octyIdentityPath(dir), '{')
    await expect(store.signer(WORKSPACE)).rejects.toBeInstanceOf(OctyIdentityError)
    expect(readFileSync(octyIdentityPath(dir), 'utf8')).toBe('{')
  })

  test('another machine running Octy has a key of its own; forgetting drops this one', async () => {
    const dir = tempDir()
    const one = createOctyIdentityStore({ path: octyIdentityPath(dir), key: sealingKey })
    const other = createOctyIdentityStore({ path: octyIdentityPath(tempDir()), key: sealingKey })
    const key = await one.signer(WORKSPACE)
    expect((await other.signer(WORKSPACE)).publicKey).not.toBe(key.publicKey)
    one.forget(WORKSPACE)
    expect((await one.signer(WORKSPACE)).publicKey).not.toBe(key.publicKey)
  })

  test('signs one request, vouched for by the machine that runs it', async () => {
    const host = await machine(21, 'rnr_host')
    const stranger = await machine(22, 'rnr_other')
    const { octy, cert } = await octyOn(host)
    const assertion = await signOctyDevRequest({
      workspaceId: RELAY_WORKSPACE,
      commandId: 'cmd_1',
      request: listRequest,
      octy,
      cert,
    })
    const verify = (overrides: Partial<Parameters<typeof verifyOctyDevRequest>[0]>) =>
      verifyOctyDevRequest({
        assertion,
        workspaceId: RELAY_WORKSPACE,
        commandId: 'cmd_1',
        request: listRequest,
        sender: host.entry,
        ...overrides,
      })
    expect(await verify({})).toBe(true)
    // Not another request, envelope, workspace, or a machine that did not vouch for the key.
    expect(await verify({ request: createRequest })).toBe(false)
    expect(await verify({ commandId: 'cmd_2' })).toBe(false)
    expect(await verify({ workspaceId: 'wsp_other' })).toBe(false)
    expect(await verify({ sender: stranger.entry })).toBe(false)
    expect(await verify({ sender: { ...host.entry, kind: 'session' } })).toBe(false)
    // Nor a certificate the host signed for some other key.
    const forged = await octyOn(stranger)
    expect(await verify({ assertion: { ...assertion, key: forged.octy.publicKey } })).toBe(false)
  })
})

describe('the controlled machine’s check of Octy', () => {
  async function setup() {
    const runner = await machine(31, 'rnr_host')
    const grants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
    const { octy, cert } = await octyOn(runner)
    const prompts: unknown[] = []
    let decide: (value: true | false | 'denied') => void = () => undefined
    const gate = (ask: boolean, which: () => OctyHost = () => ({ deviceId: 'rnr_host' })) =>
      createOctyGate({
        store: grants,
        workspaceId: WORKSPACE,
        relayWorkspaceId: RELAY_WORKSPACE,
        host: async () => which(),
        ...(ask
          ? {
              ask: (prompt) => {
                prompts.push(prompt)
                return new Promise((resolve) => {
                  decide = resolve
                })
              },
            }
          : {}),
      })
    const admit = async (
      check: ReturnType<typeof gate>,
      request: PeerDevRequest,
      sender = runner.entry,
      asked: unknown = 1
    ) =>
      check({
        assertion: await signOctyDevRequest({
          workspaceId: RELAY_WORKSPACE,
          commandId: 'cmd_1',
          request,
          octy,
          cert,
        }),
        commandId: 'cmd_1',
        request,
        tier: request.operation === 'dev.session.create' ? 'operate' : 'read',
        asked,
        sender,
      })
    return {
      runner,
      grants,
      gate,
      admit,
      prompts,
      decide: (value: true | false | 'denied') => decide(value),
    }
  }

  test('only from the machine the workspace names as Octy’s now', async () => {
    const { gate, admit, grants } = await setup()
    grants.grant({
      peerId: octyPeerId(WORKSPACE),
      peerLabel: 'Octy',
      peerKind: 'octy',
      workspaceId: WORKSPACE,
      access: 'full',
      direction: 'it-controls-this',
      via: 'account',
    })
    expect(
      (
        await admit(
          gate(false, () => ({ deviceId: 'rnr_moved' })),
          listRequest
        )
      ).refusal
    ).toEqual({
      status: 403,
      code: 'OCTY_NOT_HOST',
    })
    expect(
      (
        await admit(
          gate(false, () => 'off'),
          listRequest
        )
      ).refusal?.code
    ).toBe('OCTY_OFF')
    expect(
      (
        await admit(
          gate(false, () => undefined),
          listRequest
        )
      ).refusal
    ).toEqual({
      status: 503,
      code: 'OCTY_HOST_UNKNOWN',
    })
    const admitted = await admit(gate(false), createRequest)
    expect(admitted.caller).toMatchObject({ peerId: `octy:${WORKSPACE}`, peerLabel: 'Octy' })
    expect(admitted.caller?.access).toBe('full')
    // A machine that is not the host cannot pass its own key off as Octy's.
    const other = await machine(32, 'rnr_host')
    expect((await admit(gate(false), listRequest, other.entry)).refusal?.code).toBe(
      'OCTY_ASSERTION_INVALID'
    )
  })

  test('Octy with no grant asks this machine’s person, once, like any controller', async () => {
    const { gate, admit, prompts, decide, grants } = await setup()
    expect((await admit(gate(false), listRequest)).refusal?.code).toBe('CONTROL_GRANT_REQUIRED')
    const asking = gate(true)
    expect((await admit(asking, createRequest)).refusal?.code).toBe('CONTROL_GRANT_PENDING')
    expect((await admit(asking, createRequest)).refusal?.code).toBe('CONTROL_GRANT_PENDING')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({ access: 'full' })
    decide(true)
    await Bun.sleep(0)
    expect(octyAccess(grants, WORKSPACE).access).toBe('full')
    expect(grants.find(octyPeerId(WORKSPACE), WORKSPACE)).toMatchObject({
      peerKind: 'octy',
      peerLabel: 'Octy',
    })
    expect((await admit(asking, createRequest)).caller?.access).toBe('full')
  })

  test('a change its host never asked about is refused before anyone here is asked (adea#448)', async () => {
    const { gate, admit, prompts, grants, runner } = await setup()
    const asking = gate(true)
    // `null` stands for an older host: `undefined` would take the helper's default.
    for (const asked of [null, 0, true, '1', {}])
      expect((await admit(asking, createRequest, runner.entry, asked)).refusal).toEqual({
        status: 403,
        code: 'OCTY_APPROVAL_REQUIRED',
      })
    expect(prompts).toHaveLength(0)
    grants.grant({
      peerId: octyPeerId(WORKSPACE),
      peerLabel: 'Octy',
      peerKind: 'octy',
      workspaceId: WORKSPACE,
      access: 'full',
      direction: 'it-controls-this',
      via: 'account',
    })
    // Full access is not an approval, and a read needs none.
    expect((await admit(asking, createRequest, runner.entry, null)).refusal?.code).toBe(
      'OCTY_APPROVAL_REQUIRED'
    )
    expect((await admit(asking, listRequest, runner.entry, null)).caller?.access).toBe('full')
    expect((await admit(asking, createRequest)).caller?.access).toBe('full')
  })

  test('a denial is kept; a view grant reads but never runs work', async () => {
    const { gate, admit, decide, grants } = await setup()
    const asking = gate(true)
    await admit(asking, listRequest)
    decide('denied')
    await Bun.sleep(0)
    expect((await admit(asking, listRequest)).refusal?.code).toBe('CONTROL_GRANT_REVOKED')
    grants.grant({
      peerId: octyPeerId(WORKSPACE),
      peerLabel: 'Octy',
      peerKind: 'octy',
      workspaceId: WORKSPACE,
      access: 'view',
      direction: 'it-controls-this',
      via: 'account',
    })
    expect((await admit(asking, listRequest)).caller?.access).toBe('view')
    expect((await admit(asking, createRequest)).refusal?.code).toBe('CONTROL_GRANT_VIEW_ONLY')
  })
})

describe('an answer about Octy that the disk does not take whole', () => {
  async function answered(faults: (store: ControlGrantStore) => Partial<ControlGrantStore>) {
    const runner = await machine(33, 'rnr_host')
    const grants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
    const { octy, cert } = await octyOn(runner)
    const decisions: ((value: true | 'denied') => void)[] = []
    const check = createOctyGate({
      store: { ...grants, ...faults(grants) },
      workspaceId: WORKSPACE,
      relayWorkspaceId: RELAY_WORKSPACE,
      host: async () => ({ deviceId: 'rnr_host' }),
      ask: () => new Promise((resolve) => decisions.push(resolve)),
    })
    const admit = async () =>
      check({
        assertion: await signOctyDevRequest({
          workspaceId: RELAY_WORKSPACE,
          commandId: 'cmd_1',
          request: createRequest,
          octy,
          cert,
        }),
        commandId: 'cmd_1',
        request: createRequest,
        tier: 'operate',
        asked: 1,
        sender: runner.entry,
      })
    expect((await admit()).refusal?.code).toBe('CONTROL_GRANT_PENDING')
    return { admit, grants, decisions }
  }
  const full = () => {
    throw new Error('ENOSPC')
  }

  test('a denied Octy never has access, even when nothing more can be written', async () => {
    const { admit, grants, decisions } = await answered(() => ({ revoke: full }))
    decisions[0]!('denied')
    await Bun.sleep(0)
    expect(octyAccess(grants, WORKSPACE).access).toBe('off')
    expect((await admit()).refusal?.code).toBe('CONTROL_GRANT_REVOKED')
  })

  test('turning Octy off ends its SSH machines in the same write', () => {
    const grants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
    const { grantId } = setOctyAccess(grants, WORKSPACE, 'full')
    const controller = grants.list().find((grant) => grant.id === grantId)!
    grants.grantOn(controller, 'ssh:build', 'full')
    // The app stops right after the first write: approved again later, Octy must not get back an
    // SSH machine it was given before.
    setOctyAccess(grants, WORKSPACE, 'off')
    expect(grants.list().filter((grant) => grant.revokedAt === undefined)).toEqual([])
  })

  test('an approval that could not be saved is asked for again', async () => {
    let failing = true
    const { admit, decisions } = await answered((store) => ({
      grant: (input) => (failing ? full() : store.grant(input)),
    }))
    decisions[0]!(true)
    await Bun.sleep(0)
    failing = false
    expect((await admit()).refusal?.code).toBe('CONTROL_GRANT_PENDING')
    decisions[1]!(true)
    await Bun.sleep(0)
    expect((await admit()).caller?.access).toBe('full')
  })
})

describe('Dev requests Octy sends through the relay', () => {
  async function relaySetup() {
    const target = await machine(41, 'rnr_target')
    const runner = await machine(42, 'rnr_host')
    const keyring = {
      keyringVersion: 1,
      workspaceId: RELAY_WORKSPACE,
      revision: 1,
      issuedAt: '2026-12-01T00:00:00.000Z',
      primaryDeviceId: 'rnr_target',
      primarySigningKeyId: target.signing.keyId,
      entries: [target.entry, runner.entry],
      signature: 'x',
    } as unknown as AuthorizedSenderKeyring
    const grants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
    const { octy, cert } = await octyOn(runner)
    const callers: PeerDevCaller[] = []
    const at = new Date('2026-12-02T10:00:30.000Z')
    const handler = (octyOption: boolean) =>
      createDirectDevHandler({
        keyring: async () => keyring,
        workspaceId: RELAY_WORKSPACE,
        deviceId: 'rnr_target',
        principalId: 'user:1',
        relaySecrets: target.identity.relaySecrets,
        grants,
        peerId: (sender) => `key:${sender.senderKeyId}`,
        payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
        ...(octyOption
          ? {
              octy: {
                payloadSchemaVersion: PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
                gate: createOctyGate({
                  store: grants,
                  workspaceId: WORKSPACE,
                  relayWorkspaceId: RELAY_WORKSPACE,
                  host: async () => ({ deviceId: 'rnr_host' }),
                }),
              },
            }
          : {}),
        host: async (_request, caller) => {
          callers.push(caller)
          return { status: 200, body: { ok: true } }
        },
        startedAt: new Date('2026-12-02T10:00:00.000Z'),
        now: () => at,
      })
    const seal = async (request: PeerDevRequest, withOcty = true, asked = true) => {
      const commandId = `cmd_${crypto.randomUUID().replaceAll('-', '')}`
      const assertion = await signOctyDevRequest({
        workspaceId: RELAY_WORKSPACE,
        commandId,
        request,
        octy,
        cert,
      })
      return JSON.stringify(
        await sealAuthenticatedRelayCommand({
          recipient: { keyId: target.encryption.keyId, publicKey: target.encryption.publicKey },
          targetDeviceId: 'rnr_target',
          workspaceId: RELAY_WORKSPACE,
          commandId,
          payloadType: 'device_request',
          payloadSchemaVersion: PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
          issuedAt: at.toISOString(),
          expiresAt: new Date(at.getTime() + PEER_DEV_COMMAND_LIFETIME_MS).toISOString(),
          plaintext: new TextEncoder().encode(
            JSON.stringify({
              method: 'POST',
              path: PEER_DEV_REQUEST_PATH,
              body: request,
              ...(withOcty ? { octy: assertion } : {}),
              ...(asked ? { octyAsked: 1 } : {}),
            })
          ),
          returnKey: await generateRelayEncryptionKeyPair(),
          sender: {
            keyId: runner.signing.keyId,
            principalId: 'user:1',
            privateKey: runner.signing.privateKey,
          },
        })
      )
    }
    return { grants, handler, seal, callers, runner }
  }

  test('run as Octy under Octy’s grant here, never the sending machine’s', async () => {
    const { grants, handler, seal, callers, runner } = await relaySetup()
    // The machine that runs Octy may control this one fully; that gives Octy nothing.
    grants.grant({
      peerId: `key:${runner.signing.keyId}`,
      peerLabel: 'Host',
      workspaceId: RELAY_WORKSPACE,
      access: 'full',
      direction: 'it-controls-this',
      via: 'account',
    })
    const envelope = await seal(listRequest)
    expect(isPeerDevEnvelope(envelope)).toBe(true)
    expect(isOctyDevEnvelope(envelope)).toBe(true)
    expect(await handler(true)(envelope)).toEqual({
      status: 403,
      body: { code: 'CONTROL_GRANT_REQUIRED' },
    })
    grants.grant({
      peerId: octyPeerId(WORKSPACE),
      peerLabel: 'Octy',
      peerKind: 'octy',
      workspaceId: WORKSPACE,
      access: 'view',
      direction: 'it-controls-this',
      via: 'account',
    })
    expect((await handler(true)(await seal(listRequest))).status).toBe(200)
    expect(callers.at(-1)).toMatchObject({ peerId: `octy:${WORKSPACE}`, access: 'view' })
    expect(await handler(true)(await seal(createRequest))).toEqual({
      status: 403,
      body: { code: 'CONTROL_GRANT_VIEW_ONLY' },
    })
    // A change from a host that did not ask is refused whatever the grant allows.
    expect(await handler(true)(await seal(createRequest, true, false))).toEqual({
      status: 403,
      body: { code: 'OCTY_APPROVAL_REQUIRED' },
    })
    // Without its assertion the request is no one's; a machine without the Octy route refuses it.
    expect(await handler(true)(await seal(listRequest, false))).toEqual({
      status: 403,
      body: { code: 'OCTY_ASSERTION_INVALID' },
    })
    expect(await handler(false)(await seal(listRequest))).toEqual({
      status: 400,
      body: { code: 'PEER_DEV_INVALID' },
    })
    expect(callers).toHaveLength(1)
  })
})

describe('Octy’s access, as Settings › Octy › Machines sets it', () => {
  const scope = {
    accountId: 'local',
    workspaceId: 'local',
    runtimeNodeId: 'n',
  } as unknown as DevCommand['scope']

  function links() {
    let at = Date.parse('2026-12-02T10:00:00.000Z')
    const own = createControlGrantStore({
      path: controlGrantsPath(tempDir()),
      now: () => new Date((at += 1_000)),
    })
    const sources = [{ store: own, revoke: async (grant: ControlGrant) => own.revoke(grant.id) }]
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerControlLinksRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => {
          providers.set(operation, handler as (command: DevCommand) => Promise<unknown>)
        },
      },
      scope,
      grants: sources,
      sshMachines: async () => ['build'],
    })
    const call = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope, body } as DevCommand) as Promise<any>
    return { own, sources, call }
  }

  test('this computer sets Octy’s grant; its SSH machines follow Octy’s grant here', async () => {
    const { sources, call } = links()
    const peer = octyPeerId(WORKSPACE)
    expect(
      decodeOctyMachineAccess(await call('dev.machine.octyGet', { workspaceId: WORKSPACE }))
    ).toEqual({ access: 'off' })
    const full = decodeOctyMachineAccess(
      await call('dev.machine.octySet', { workspaceId: WORKSPACE, access: 'full' })
    )
    expect(full.access).toBe('full')
    // Octy is listed with this machine's other controllers.
    const listed = (await call('dev.machine.grantList', {})).items
    expect(listed).toEqual([
      expect.objectContaining({ id: full.grantId, peerKind: 'octy', peerLabel: 'Octy' }),
    ])
    await call('dev.machine.grantSet', {
      grantId: full.grantId,
      target: 'ssh:build',
      access: 'full',
    })
    expect(sshTargetAccess(sources, peer, 'ssh:build')).toBe('full')
    // Narrowed here, its SSH machine narrows with it rather than being left behind.
    const view = await call('dev.machine.octySet', { workspaceId: WORKSPACE, access: 'view' })
    expect(view.grantId).not.toBe(full.grantId)
    expect(sshTargetAccess(sources, peer, 'ssh:build')).toBe('view')
    // Setting what it already has changes nothing.
    expect(await call('dev.machine.octySet', { workspaceId: WORKSPACE, access: 'view' })).toEqual(
      view
    )
    await call('dev.machine.octySet', { workspaceId: WORKSPACE, access: 'off' })
    expect(await call('dev.machine.octyGet', { workspaceId: WORKSPACE })).toEqual({ access: 'off' })
    expect(sshTargetAccess(sources, peer, 'ssh:build')).toBeUndefined()
  })
})

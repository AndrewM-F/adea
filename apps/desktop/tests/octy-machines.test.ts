// Octy's machines tool (adea#313): the machine that runs Octy lists the workspace's machines and
// sends them Dev requests signed with Octy's key, and each machine's own grant for Octy decides.
// The requests here go through the real controlled-machine handler and gate (direct-dev.ts,
// octy-gate.ts), with Adea's relay route reduced to handing the envelope over.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { importContentKey, openContent } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_OPERATIONS,
  PEER_DEV_RELAY_SCHEMA_VERSION,
  peerDevTier,
} from '../../../packages/types/src/peer-dev'
import { parseSealedText } from '../../../packages/types/src/sealed-text'
import {
  controlGrantsPath,
  createControlGrantStore,
  octyPeerId,
} from '../shell/src/pi-device/control-grants'
import {
  createDirectDevHandler,
  type PeerDevCaller,
  type PeerDevHost,
} from '../shell/src/pi-device/direct-dev'
import {
  createChannelAuthority,
  INTERNAL_DISPATCH_MARKER,
} from '../shell/src/dev-runtime/channel/authority'
import { registerFilesRuntime } from '../shell/src/dev-runtime/files/register'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { derivePiDeviceIdentity, deriveOctyIdentityKey } from '../shell/src/pi-device/identity'
import {
  createOctyGate,
  octyAccess,
  octyTurnedOff,
  setOctyAccess,
  type OctyAccessPrompt,
  type OctyHost,
} from '../shell/src/pi-device/octy-gate'
import { piHostEnvironment, piHostSecrets } from '../shell/src/pi-device/host'
import {
  PI_HOST_BUNDLE_PIN,
  readPiHostBundlePin,
  releaseAsksForOcty,
  resolvePiHostBundle,
} from '../shell/src/pi-device/index'
import { createOctyIdentityStore, octyIdentityPath } from '../shell/src/pi-device/octy-identity'
import {
  createOctyMachines,
  OCTY_MACHINES_CHECK_PATH,
  OCTY_MACHINES_LIST_PATH,
  OCTY_MACHINES_RUN_PATH,
  OCTY_RESULTS_PUBLISH_PATH,
  octyAccessFromAnswer,
  octyResultArtifact,
  octyRunRequest,
  startOctyMachinesBridge,
  type OctyMachines,
  type OctyResultSeal,
} from '../shell/src/pi-device/octy-machines'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'adea-octy-machines-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const RELAY_WORKSPACE = 'wsp_relay'
const WORKSPACE = '0b7a3c1e-5d2f-4a6b-9c8d-1e2f3a4b5c6d'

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

async function setup(
  options: {
    host?: () => OctyHost
    /** Whether the running host asks before a change; the pinned one does. */
    asksBeforeChanges?: boolean
    createArtifact?: (artifact: Record<string, unknown>) => Promise<Response>
    /** What a result is sealed with; nothing when omitted, as before sealed names. */
    resultSeal?: () => Promise<OctyResultSeal | undefined>
    /** The target's Dev Runtime, for the requests it answers; the reduced one below otherwise. */
    devRuntime?: PeerDevHost
    /** What Adea's relay makes of the target's answer; unchanged when omitted. */
    relay?: (answer: Response) => Promise<Response>
  } = {}
) {
  const runner = await machine(51, 'rnr_host')
  const target = await machine(52, 'rnr_target')
  const keyring = {
    keyringVersion: 1,
    workspaceId: RELAY_WORKSPACE,
    revision: 1,
    issuedAt: '2026-12-01T00:00:00.000Z',
    primaryDeviceId: 'rnr_host',
    primarySigningKeyId: runner.signing.keyId,
    entries: [runner.entry, target.entry],
    signature: 'x',
  } as unknown as AuthorizedSenderKeyring
  // The target's own grants, and Octy's grant on the machine that runs it.
  const grants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
  const hereGrants = createControlGrantStore({ path: controlGrantsPath(tempDir()) })
  const host = options.host ?? (() => ({ deviceId: 'rnr_host' }))
  const prompts: OctyAccessPrompt[] = []
  const callers: PeerDevCaller[] = []
  const requests: unknown[] = []
  const handler = createDirectDevHandler({
    keyring: async () => keyring,
    workspaceId: RELAY_WORKSPACE,
    deviceId: 'rnr_target',
    principalId: 'user:1',
    relaySecrets: target.identity.relaySecrets,
    grants,
    peerId: (sender) => `key:${sender.senderKeyId}`,
    payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
    octy: {
      payloadSchemaVersion: PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
      gate: createOctyGate({
        store: grants,
        workspaceId: WORKSPACE,
        relayWorkspaceId: RELAY_WORKSPACE,
        host: async () => host(),
        ask: (prompt) => {
          prompts.push(prompt)
          return new Promise(() => undefined)
        },
      }),
    },
    // The target's Dev Runtime, reduced to the answers these tests read.
    host: async (request, caller) => {
      callers.push(caller)
      requests.push(request)
      if (options.devRuntime) return options.devRuntime(request, caller)
      if (request.operation === 'dev.machine.octyGet')
        return { status: 200, body: { ok: true, value: octyAccess(grants, WORKSPACE) } }
      if (request.operation === 'dev.worktree.create')
        return {
          status: 200,
          body: {
            ok: false,
            error: { code: 'invalid_state', message: 'command was malformed: command.body.repoId' },
          },
        }
      return { status: 200, body: { ok: true, value: { ran: request.operation } } }
    },
  })
  const posted: string[] = []
  const octyKeys = createOctyIdentityStore({
    path: octyIdentityPath(tempDir()),
    key: () => deriveOctyIdentityKey(Buffer.alloc(32, 9)),
  })
  const machines = createOctyMachines({
    workspaceId: WORKSPACE,
    relayWorkspaceId: RELAY_WORKSPACE,
    deviceId: 'rnr_host',
    relaySecrets: runner.identity.relaySecrets,
    octyKeys,
    octyHost: async () => host(),
    keyring: async () => keyring,
    nodes: async () => [
      {
        id: 'node-host',
        controlPlaneRuntimeNodeRefId: 'rnr_host',
        displayName: 'Mac',
        pairingState: 'paired',
      },
      {
        id: 'node-target',
        controlPlaneRuntimeNodeRefId: 'rnr_target',
        displayName: 'Build box',
        pairingState: 'paired',
      },
    ],
    // Adea's relay route: the envelope to the machine, its answer back unchanged.
    post: async (runtimeNodeId, envelope) => {
      posted.push(runtimeNodeId)
      if (runtimeNodeId !== 'node-target')
        return Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 409 })
      const answer = await handler(envelope)
      const response = Response.json(answer.body, { status: answer.status })
      return options.relay ? options.relay(response) : response
    },
    asksBeforeChanges: options.asksBeforeChanges ?? true,
    octyHere: () => octyAccess(hereGrants, WORKSPACE).access,
    octyOffHere: () => octyTurnedOff(hereGrants, WORKSPACE),
    ...(options.createArtifact ? { createArtifact: options.createArtifact } : {}),
    resultSeal: options.resultSeal ?? (async () => undefined),
  })
  const grantOcty = (access: 'view' | 'full') =>
    grants.grant({
      peerId: octyPeerId(WORKSPACE),
      peerLabel: 'Octy',
      peerKind: 'octy',
      workspaceId: WORKSPACE,
      access,
      direction: 'it-controls-this',
      via: 'account',
    })
  return { machines, grants, hereGrants, grantOcty, prompts, callers, requests, posted, runner }
}

describe('Octy’s machines tool', () => {
  test('lists the machines with Octy’s grant on each, and the read asks nobody', async () => {
    const { machines, prompts, grantOcty } = await setup()
    const listed = await machines.list()
    expect(listed).toEqual({
      status: 200,
      body: {
        machines: [
          { machineId: 'rnr_host', name: 'Mac', thisMachine: true, octy: 'off' },
          { machineId: 'rnr_target', name: 'Build box', thisMachine: false, octy: 'off' },
        ],
      },
    })
    expect(prompts).toHaveLength(0)
    grantOcty('view')
    expect(((await machines.list()).body as { machines: { octy: string }[] }).machines[1]).toEqual(
      expect.objectContaining({ machineId: 'rnr_target', octy: 'view' })
    )
  })

  test('runs a Dev operation as Octy, under the target’s grant for Octy', async () => {
    const { machines, prompts, grantOcty, callers } = await setup()
    // No grant there: the machine’s person is asked, and nothing runs meanwhile.
    expect(
      await machines.run({ machineId: 'rnr_target', operation: 'dev.session.list', body: {} })
    ).toEqual({ status: 403, body: { code: 'CONTROL_GRANT_PENDING' } })
    expect(prompts).toEqual([expect.objectContaining({ access: 'view' })])
    expect(callers).toHaveLength(0)
    grantOcty('view')
    expect(
      await machines.run({ machineId: 'rnr_target', operation: 'dev.session.list', body: {} })
    ).toEqual({ status: 200, body: { ok: true, value: { ran: 'dev.session.list' } } })
    expect(callers.at(-1)).toMatchObject({ peerId: `octy:${WORKSPACE}`, access: 'view' })
    expect(
      await machines.run({ machineId: 'rnr_target', operation: 'dev.session.create', body: {} })
    ).toEqual({ status: 403, body: { code: 'CONTROL_GRANT_VIEW_ONLY' } })
    grantOcty('full')
    expect(
      (await machines.run({ machineId: 'rnr_target', operation: 'dev.session.create', body: {} }))
        .status
    ).toBe(200)
    expect(callers.at(-1)).toMatchObject({ peerId: `octy:${WORKSPACE}`, access: 'full' })
  })

  test('a change whose answer was lost reads as unknown, so Octy does not make it twice', async () => {
    const unknown = { status: 504, body: { code: 'OCTY_MACHINES_OUTCOME_UNKNOWN' } }
    const lost: [string, () => Promise<Response>, string][] = [
      ['timed out', () => Promise.reject(new Error('TimeoutError')), 'RELAY_UNAVAILABLE'],
      [
        'the machine dropped off',
        async () => Response.json({ code: 'RELAY_UNAVAILABLE' }, { status: 502 }),
        'RELAY_UNAVAILABLE',
      ],
      ['no code', async () => new Response('gateway', { status: 524 }), 'RELAY_UNAVAILABLE'],
      ['unreadable', async () => new Response('{"cut'), 'RELAY_RESULT_INVALID'],
    ]
    for (const [name, relay, code] of lost) {
      const { machines, grantOcty, requests } = await setup({ relay })
      grantOcty('full')
      const run = (operation: string) =>
        machines.run({ machineId: 'rnr_target', operation, body: {} })
      expect(await run('dev.session.create'), name).toEqual(unknown)
      // The machine did run it; only its answer was lost.
      expect(requests, name).toHaveLength(1)
      // A read is safe to repeat, so it still says why it failed.
      expect(await run('dev.session.list'), name).toEqual({ status: 502, body: { code } })
    }
  })

  test('a change the machine never ran is still refused', async () => {
    for (const [status, code] of [
      [409, 'RELAY_DEVICE_OFFLINE'],
      [503, 'RELAY_DEVICE_BUSY'],
      [503, 'CONTROL_GRANTS_UNAVAILABLE'],
    ] as const) {
      const { machines, grantOcty } = await setup({
        relay: async () => Response.json({ code }, { status }),
      })
      grantOcty('full')
      expect(
        await machines.run({ machineId: 'rnr_target', operation: 'dev.session.create', body: {} })
      ).toEqual({ status, body: { code } })
    }
  })

  test('a host that cannot ask sends none of Octy’s changes, only its reads (adea#448)', async () => {
    const old = await setup({ asksBeforeChanges: false })
    old.grantOcty('full')
    const asks = await setup()
    asks.grantOcty('full')
    for (const [operation, tier] of Object.entries(PEER_DEV_OPERATIONS)) {
      // Refused for its shape or not at all: what matters is that no change leaves this machine.
      const call = { machineId: 'rnr_target', operation, body: {} }
      const shaped = !('message' in octyRunRequest(call))
      const sent = old.posted.length
      const answer = await old.machines.run(call)
      if (tier === 'operate') {
        if (shaped)
          expect(answer).toMatchObject({ status: 403, body: { code: 'OCTY_APPROVAL_REQUIRED' } })
        expect(old.posted).toHaveLength(sent)
      } else if (shaped) expect(old.posted.length).toBe(sent + 1)
    }
    const write = {
      machineId: 'rnr_target',
      operation: 'peer.terminal.write',
      body: { terminalId: 'ter_1', generation: 2, text: 'echo hi' },
    }
    const posted = old.posted.length
    expect(await old.machines.run(write)).toMatchObject({
      status: 403,
      body: { code: 'OCTY_APPROVAL_REQUIRED', message: expect.stringContaining('Update ADEA') },
    })
    expect(old.posted).toHaveLength(posted)
    expect((await asks.machines.run(write)).status).toBe(200)
  })

  test('what the agent host runs without asking is a read here too (adea#448)', () => {
    // The Control Plane's read list (PI_OCTY_MACHINES_READ_OPERATIONS, workspace-v10.19.0).
    const unasked = [
      'peer.hello',
      'peer.terminal.read',
      'peer.usage.limits',
      'dev.project.list',
      'dev.project.get',
      'dev.project.folderList',
      'dev.project.bookmarks',
      'dev.worktree.list',
      'dev.session.list',
      'dev.session.get',
      'dev.terminal.list',
      'dev.harness.runs',
      'dev.harness.inventory',
      'dev.harness.installStatus',
      'dev.prerequisites.status',
      'dev.machine.octyGet',
    ]
    const reads = Object.keys(PEER_DEV_OPERATIONS).filter((each) => peerDevTier(each) === 'read')
    expect(reads.toSorted()).toEqual(unasked.toSorted())
  })

  test('refuses operations no grant governs, unknown machines, and a machine not running Octy', async () => {
    const { machines, posted } = await setup()
    for (const call of [
      { machineId: 'rnr_target', operation: 'dev.fs.write', body: {} },
      { machineId: 'rnr_target', operation: 'dev.session.list', body: 'x' },
      { machineId: 'rnr_target', operation: 'dev.session.list', body: {}, extra: 1 },
      { operation: 'dev.session.list', body: {} },
    ])
      expect(await machines.run(call)).toMatchObject({
        status: 400,
        body: { code: 'PEER_DEV_INVALID', message: expect.any(String) },
      })
    expect(
      await machines.run({ machineId: 'rnr_gone', operation: 'dev.session.list', body: {} })
    ).toEqual({ status: 404, body: { code: 'OCTY_MACHINE_UNKNOWN' } })
    expect(posted).toHaveLength(0)

    for (const host of [
      () => ({ deviceId: 'rnr_target' }),
      () => 'off' as const,
      () => undefined,
    ]) {
      const moved = await setup({ host })
      expect(await moved.machines.list()).toEqual({
        status: 403,
        body: { code: 'OCTY_NOT_HOST' },
      })
      expect(
        await moved.machines.run({
          machineId: 'rnr_target',
          operation: 'dev.session.list',
          body: {},
        })
      ).toEqual({ status: 403, body: { code: 'OCTY_NOT_HOST' } })
      expect(moved.posted).toHaveLength(0)
    }
  })

  test('Octy types text, binds a resource from the body, and reads what a body takes', async () => {
    const { machines, grantOcty, requests } = await setup()
    grantOcty('full')
    // Plain text reaches the machine as the base64 bytes a terminal write takes (adea#448).
    expect(
      (
        await machines.run({
          machineId: 'rnr_target',
          operation: 'peer.terminal.write',
          body: { terminalId: 'ter_1', generation: 2, text: 'echo hi\n' },
        })
      ).status
    ).toBe(200)
    expect(requests.at(-1)).toEqual({
      v: 1,
      operation: 'peer.terminal.write',
      body: {
        terminalId: 'ter_1',
        generation: 2,
        data: Buffer.from('echo hi\n').toString('base64'),
      },
    })
    // A session's operation is bound to the session its body names, at its generation.
    await machines.run({
      machineId: 'rnr_target',
      operation: 'dev.session.followUps',
      body: { runtimeSessionId: 'rs_1', expectedGeneration: 3, action: 'list' },
    })
    expect(requests.at(-1)).toMatchObject({
      resource: { kind: 'runtime_session', id: 'rs_1', generation: 3 },
    })
    // A refusal of the call's shape says what the body is.
    expect(
      await machines.run({ machineId: 'rnr_target', operation: 'dev.worktree.create', body: {} })
    ).toMatchObject({
      status: 200,
      body: { ok: false, expected: expect.stringContaining('repoId: string') },
    })
    expect(
      await machines.run({
        machineId: 'rnr_target',
        operation: 'peer.terminal.write',
        body: { terminalId: 'ter_1', generation: 2, text: 'a', data: 'YQ==' },
      })
    ).toMatchObject({
      status: 400,
      body: {
        code: 'PEER_DEV_INVALID',
        message: 'body: give text or data, not both',
        expected: expect.stringContaining('text: string'),
      },
    })
    expect(octyRunRequest({ machineId: 'm', operation: 'dev.session.list', body: [] })).toEqual({
      message: 'body: expected a JSON object',
    })
  })

  test('an approval given after Octy’s access was turned off runs nothing (adea#527)', async () => {
    const { machines, grants, grantOcty, requests } = await setup()
    grantOcty('full')
    const write = {
      machineId: 'rnr_target',
      operation: 'peer.terminal.write',
      body: { terminalId: 'ter_1', generation: 2, text: 'echo hi\n' },
    }
    const waiting = { machineId: 'rnr_target', operation: 'peer.terminal.write' }
    expect(await machines.check(write)).toEqual({ status: 200, body: { ok: true } })
    // The person is asked, and turns Octy off on that machine before anyone answers.
    setOctyAccess(grants, WORKSPACE, 'off')
    // The open request is told to close, and an approval that still arrives is refused there.
    expect(await machines.check(waiting)).toMatchObject({
      status: 403,
      body: { code: 'CONTROL_GRANT_REVOKED' },
    })
    expect(await machines.run(write)).toEqual({
      status: 403,
      body: { code: 'CONTROL_GRANT_REVOKED' },
    })
    // View access allows no change either.
    grantOcty('view')
    expect((await machines.check(waiting)).body).toMatchObject({ code: 'CONTROL_GRANT_VIEW_ONLY' })
    expect((await machines.run(write)).body).toEqual({ code: 'CONTROL_GRANT_VIEW_ONLY' })
    // Only Octy's reads of its own access reached the machine's Dev Runtime.
    const asked = requests.map((request) => (request as { operation: string }).operation)
    expect(new Set(asked)).toEqual(new Set(['dev.machine.octyGet']))
  })

  test('the machine that runs Octy answers for itself, without Adea (adea#527)', async () => {
    const { machines, hereGrants, posted } = await setup()
    const here = { machineId: 'rnr_host', operation: 'dev.session.create' }
    // Nobody decided yet: the change itself asks this machine's person, as before.
    expect((await machines.check(here)).status).toBe(200)
    setOctyAccess(hereGrants, WORKSPACE, 'full')
    expect((await machines.check(here)).status).toBe(200)
    setOctyAccess(hereGrants, WORKSPACE, 'off')
    expect((await machines.check(here)).body).toMatchObject({ code: 'CONTROL_GRANT_REVOKED' })
    expect(posted).toHaveLength(0)
  })

  test('a request that cannot run is refused before anyone is asked (adea#527)', async () => {
    const { machines, grantOcty, requests } = await setup()
    grantOcty('full')
    const check = async (operation: string, body: unknown = {}) =>
      await machines.check({ machineId: 'rnr_target', operation, body })
    for (const [operation, body, message] of [
      ['shell.exec', { command: 'ls' }, 'operation: not a Dev operation'],
      ['dev.worktree.create', {}, 'body.projectId'],
      ['dev.session.create', { projectId: 'p1', shell: 'zsh' }, 'body.shell'],
      ['dev.session.rename', { runtimeSessionId: 'rs_1', displayName: 'a' }, 'expectedGeneration'],
      ['peer.terminal.write', { text: 'echo hi' }, 'terminalId'],
      ['dev.files.write', { worktreeId: 'wt', path: '/etc/hosts', text: '' }, 'relative'],
      ['dev.files.write', { worktreeId: 'wt', path: 'a/../../b', text: '' }, 'relative'],
      ['dev.files.write', { worktreeId: 'wt', path: 'C:\\a.txt', text: '' }, 'relative'],
      ['dev.files.write', { worktreeId: 'wt', path: 'a', text: 'a'.repeat(40_000) }, 'at most'],
    ] as const) {
      const refused = await check(operation, body)
      expect(refused, operation).toMatchObject({ status: 400, body: { code: 'PEER_DEV_INVALID' } })
      expect((refused.body as { message: string }).message, operation).toContain(message)
    }
    expect((await check('dev.worktree.create')).body).toHaveProperty('expected')
    // What a machine never runs for Octy, whatever its grant.
    for (const operation of [
      'dev.git.pushCommit',
      'dev.session.answerHarnessApproval',
      'peer.roam',
    ])
      expect((await check(operation)).body, operation).toMatchObject({ code: 'OCTY_NOT_ALLOWED' })
    expect(
      (await machines.check({ machineId: 'gone', operation: 'dev.files.write', body: {} })).status
    ).toBe(404)
    // The machine was only read, never asked for a change.
    for (const request of requests)
      expect(peerDevTier((request as { operation: string }).operation)).toBe('read')
    expect(
      await check('dev.worktree.create', {
        projectId: 'p1',
        repoId: 'r1',
        baseRef: 'main',
        branchName: 'fix/a',
      })
    ).toEqual({ status: 200, body: { ok: true } })
  })

  test('what cannot be told decides nothing, so the person is still asked (adea#527)', async () => {
    const call = { machineId: 'rnr_target', operation: 'dev.session.create' }
    const offline = await setup({
      relay: async () => Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 409 }),
    })
    offline.grantOcty('full')
    expect((await offline.machines.check(call)).status).toBe(200)
    expect((await (await setup({ host: () => undefined })).machines.check(call)).status).toBe(200)
    expect((await (await setup({ host: () => 'off' })).machines.check(call)).status).toBe(403)
    // No grant yet: the check never asks the machine's person; the change does.
    const fresh = await setup()
    expect((await fresh.machines.check(call)).status).toBe(200)
    expect(fresh.prompts).toHaveLength(0)
  })

  test('Octy saves, reads and lists files by a plain path, each in one request (adea#527)', async () => {
    const root = join(realpathSync(tempDir()), 'worktree')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/main.ts'), 'old\n')
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const { identity: rootIdentity } = directoryIdentity(root)
    const authority = createChannelAuthority({
      shellHost: '127.0.0.1',
      shellOrigin: 'https://127.0.0.1:4789',
    })
    registerFilesRuntime({
      authority,
      scope,
      resolveWorktree: (id) =>
        id === 'wt_1'
          ? {
              canonicalRoot: root,
              rootIdentity: { ...rootIdentity },
              generation: 7,
              lifecycle: 'ready',
            }
          : undefined,
      rgPath: () => 'rg',
    })
    const devRuntime = createPeerDevRuntimeHost({
      scope,
      label: () => 'Build box',
      dispatch: async (command) => {
        const own = command.operation === 'dev.machine.octyGet'
        if (!own && command.operation !== 'dev.worktree.list')
          return authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, command)
        const last = command.body.cursor === 'next'
        const worktrees = {
          items: last ? [{ id: 'wt_1', rootIdentity, generation: 7 }] : [{ id: 'wt_0' }],
          ...(last ? {} : { nextCursor: 'next' }),
        }
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: own ? { access: 'full' } : worktrees,
          observedAt: new Date().toISOString(),
        } as never
      },
    })
    const { machines, grantOcty } = await setup({ devRuntime })
    grantOcty('full')
    const call = (operation: string, body: Record<string, unknown>) => ({
      machineId: 'rnr_target',
      operation,
      body: { worktreeId: 'wt_1', ...body },
    })
    for (const [path, text] of [
      ['src/main.ts', 'new é\n'],
      ['src/deep/new.ts', 'made\n'],
    ] as const) {
      const save = call('dev.files.write', { path, text })
      expect(await machines.check(save)).toEqual({ status: 200, body: { ok: true } })
      expect((await machines.run(save)).body, path).toMatchObject({ ok: true })
      expect(readFileSync(join(root, path), 'utf8')).toBe(text)
      expect(
        (await machines.run(call('dev.files.read', { path }))).body as { value: unknown }
      ).toMatchObject({ ok: true, value: { text, eof: true } })
    }
    const list = call('dev.files.list', { path: '.' })
    expect((await machines.check(list)).status).toBe(200)
    expect((await machines.run(list)).body).toMatchObject({
      value: { items: [{ path: { relativePath: 'src' }, kind: 'directory' }] },
    })
    for (const operation of ['check', 'run'] as const)
      expect(
        await machines[operation](call('dev.files.write', { worktreeId: 'x', path: 'a', text: '' }))
      ).toMatchObject({ status: 404, body: { code: 'WORKTREE_UNKNOWN' } })
  })

  test('publishes a result as an artifact on the machine that holds it', async () => {
    const created: Record<string, unknown>[] = []
    const { machines } = await setup({
      createArtifact: async (artifact) => {
        created.push(artifact)
        return Response.json({ artifact: { id: 'art-1' } }, { status: 201 })
      },
    })
    const conversationRef = `conv_${'b'.repeat(64)}`
    expect(
      await machines.publish({
        title: 'Q3 pricing brief',
        summary: 'Prices by plan',
        machineId: 'rnr_target',
        path: '/home/me/brief.md',
        conversationRef,
      })
    ).toEqual({ status: 201, body: { resultId: 'art-1' } })
    expect(created[0]).toMatchObject({
      filename: 'Q3 pricing brief',
      mediaType: 'text/markdown',
      availability: 'available',
      sizeBytes: 0,
      sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: 'node-host' },
      location: { type: 'runtime_node', runtimeNodeId: 'node-target' },
      provenance: {
        kind: 'octy_result',
        conversationRef,
        summary: 'Prices by plan',
        machineId: 'rnr_target',
        name: 'brief.md',
      },
    })
    expect(String(created[0]!.sourceArtifactRef)).toMatch(/^octy-result:[0-9a-f]{64}$/)
    // The path stays on the machine; only the file's name is recorded.
    expect(JSON.stringify(created[0])).not.toContain('home/me')
    // A link is recorded on the machine that runs Octy; the same result is the same record.
    await machines.publish({ title: 'MR', url: 'https://gitlab.com/a/b/-/merge_requests/1' })
    await machines.publish({ title: 'MR', url: 'https://gitlab.com/a/b/-/merge_requests/1' })
    expect(created[1]).toMatchObject({
      location: { type: 'runtime_node', runtimeNodeId: 'node-host' },
      provenance: { kind: 'octy_result', url: 'https://gitlab.com/a/b/-/merge_requests/1' },
    })
    expect(created[2]!.sourceArtifactRef).toBe(created[1]!.sourceArtifactRef)
    for (const bad of [
      { title: 'x', url: 'http://example.com' },
      { title: 'x', machineId: 'rnr_target', path: 'relative.md' },
      { title: 'x', machineId: 'rnr_target', path: '/a/../b' },
      { title: 'two\nlines', url: 'https://example.com' },
      { title: 'x', url: 'https://example.com', machineId: 'rnr_target' },
    ])
      expect((await machines.publish(bad)).status).toBe(400)
    expect(
      (await machines.publish({ title: 'x', machineId: 'rnr_gone', path: '/a.md' })).body
    ).toEqual({ code: 'OCTY_MACHINE_UNKNOWN' })
    expect(created).toHaveLength(3)
  })

  test('seals what a result says once the workspace seals its names', async () => {
    const created: Record<string, unknown>[] = []
    const contentKey = await importContentKey(1, new Uint8Array(32).fill(5))
    let refKey = Buffer.alloc(32, 1)
    const { machines } = await setup({
      createArtifact: async (artifact) => {
        created.push(artifact)
        return Response.json({ artifact: { id: artifact.id } }, { status: 201 })
      },
      resultSeal: async () => ({ contentKey, workspaceId: RELAY_WORKSPACE, refKey }),
    })
    const result = {
      title: 'Canary pricing',
      summary: 'Canary summary',
      machineId: 'rnr_target',
      path: '/home/me/canary.md',
    }
    await machines.publish(result)
    await machines.publish(result)
    refKey = Buffer.alloc(32, 2)
    await machines.publish(result)
    expect(JSON.stringify(created)).not.toMatch(/canary/i)
    const open = async (text: unknown) => {
      const seal = parseSealedText(text as string)!
      expect(seal.recordId).toBe(created[0]!.id as string)
      return openContent(
        contentKey,
        { workspaceId: RELAY_WORKSPACE, messageId: seal.recordId, field: seal.field },
        { ckv: seal.ckv, nonce: seal.nonce, ciphertext: seal.ciphertext }
      )
    }
    const provenance = created[0]!.provenance as Record<string, unknown>
    expect(await open(created[0]!.filename)).toBe('Canary pricing')
    expect(JSON.parse(await open(provenance.details))).toEqual({
      summary: 'Canary summary',
      name: 'canary.md',
    })
    expect(provenance).toMatchObject({ kind: 'octy_result', machineId: 'rnr_target' })
    expect(provenance).not.toHaveProperty('summary')
    // The same result is the same record, and its name cannot be recomputed without the key.
    expect(created[1]!.sourceArtifactRef).toBe(created[0]!.sourceArtifactRef)
    expect(created[2]!.sourceArtifactRef).not.toBe(created[0]!.sourceArtifactRef)
    expect(created[0]!.checksumSha256).not.toBe(
      octyResultArtifact(result, 'node-target', 'node-host').checksumSha256
    )
  })

  test('publishes nothing while it cannot tell whether names are sealed', async () => {
    let created = 0
    const { machines } = await setup({
      createArtifact: async () => {
        created += 1
        return Response.json({}, { status: 201 })
      },
      resultSeal: async () => {
        throw new Error('RELAY_KEYRING_UNAVAILABLE')
      },
    })
    expect((await machines.publish({ title: 'x', url: 'https://example.com' })).status).toBe(502)
    expect(created).toBe(0)
  })

  test('reads a refusal in the clear as Octy’s access', () => {
    expect(octyAccessFromAnswer({ status: 403, body: { code: 'CONTROL_GRANT_REVOKED' } })).toBe(
      'off'
    )
    expect(octyAccessFromAnswer({ status: 403, body: { code: 'CONTROL_GRANT_PENDING' } })).toBe(
      'pending'
    )
    expect(octyAccessFromAnswer({ status: 409, body: { code: 'RELAY_DEVICE_OFFLINE' } })).toBe(
      'unknown'
    )
    expect(octyAccessFromAnswer({ status: 200, body: { ok: true, value: { access: 'x' } } })).toBe(
      'unknown'
    )
  })
})

describe('the bridge the Pi host calls', () => {
  test('answers only the launch token, never a web page, and forwards to the sender', async () => {
    let machines: OctyMachines | undefined
    const runs: unknown[] = []
    const bridge = startOctyMachinesBridge({ machines: () => machines })
    cleanups.push(() => bridge.stop())
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const call = (path: string, headers: Record<string, string>, body: unknown = {}) =>
      fetch(`${bridge.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
    const auth = { authorization: `Bearer ${bridge.token}` }
    expect((await call(OCTY_MACHINES_LIST_PATH, auth)).status).toBe(503)
    machines = {
      list: async () => ({ status: 200, body: { machines: [] } }),
      run: async (input) => {
        runs.push(input)
        return { status: 403, body: { code: 'CONTROL_GRANT_REQUIRED' } }
      },
      check: async () => ({ status: 200, body: { ok: true } }),
      publish: async (input) => {
        runs.push(input)
        return { status: 201, body: { resultId: 'r1' } }
      },
    }
    expect((await call(OCTY_MACHINES_LIST_PATH, {})).status).toBe(401)
    expect((await call(OCTY_MACHINES_LIST_PATH, { authorization: 'Bearer nope' })).status).toBe(401)
    expect(
      (await call(OCTY_MACHINES_LIST_PATH, { ...auth, origin: 'https://example.com' })).status
    ).toBe(403)
    expect((await call('/v1/other', auth)).status).toBe(404)
    const listed = await call(OCTY_MACHINES_LIST_PATH, auth)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ status: 200, body: { machines: [] } })
    const run = { machineId: 'rnr_target', operation: 'dev.session.list', body: {} }
    const ran = await call(OCTY_MACHINES_RUN_PATH, auth, run)
    expect(await ran.json()).toEqual({ status: 403, body: { code: 'CONTROL_GRANT_REQUIRED' } })
    const checked = await call(OCTY_MACHINES_CHECK_PATH, auth, run)
    expect(await checked.json()).toEqual({ status: 200, body: { ok: true } })
    // A check runs nothing.
    expect(runs).toEqual([run])
    const published = await call(OCTY_RESULTS_PUBLISH_PATH, auth, { title: 'x' })
    expect(await published.json()).toEqual({ status: 201, body: { resultId: 'r1' } })
    expect(runs.at(-1)).toEqual({ title: 'x' })
    const bad = await fetch(`${bridge.url}${OCTY_MACHINES_RUN_PATH}`, {
      method: 'POST',
      headers: auth,
      body: '{',
    })
    expect(bad.status).toBe(400)
  })
})

describe('the Pi host launch', () => {
  const pairing = {
    controlPlaneWorkspaceId: 'ws-1',
    assertionIssuer: 'https://relay.example/rnr_test',
    runtimeNodeRefId: 'node',
    relay: { principalId: 'p', primaryDeviceId: 'd', primarySigningPublicKey: 'k' },
  } as never
  const identity = {
    hostSecret: 'host-secret',
    relaySecrets: { signingSeed: 'seed', encryptionPrivateKey: 'enc' },
    contentKeySeed: 'content',
  } as never
  const bridge = { url: 'http://127.0.0.1:47200', token: 'launch-token' }
  const sha256 = 'a'.repeat(64)

  test('names the bridge to a bundle that takes it, with its token on stdin only', () => {
    const env = (octyMachines?: 1) =>
      piHostEnvironment({
        dataDir: '/data/pi',
        port: 47100,
        pairing,
        localServicePublicKey: 'pub',
        bundle: { path: '/b.js', sha256, ...(octyMachines ? { octyMachines } : {}) },
        octyMachines: bridge,
        inherited: {},
      })
    expect(env(1).PI_HOST_OCTY_MACHINES_URL).toBe(bridge.url)
    expect(Object.values(env(1))).not.toContain(bridge.token)
    expect(env()).not.toHaveProperty('PI_HOST_OCTY_MACHINES_URL')
    expect(JSON.parse(piHostSecrets(identity, pairing, undefined, bridge))).toMatchObject({
      PI_HOST_OCTY_MACHINES_TOKEN: 'launch-token',
    })
    expect(JSON.parse(piHostSecrets(identity, pairing))).not.toHaveProperty(
      'PI_HOST_OCTY_MACHINES_TOKEN'
    )
  })

  test('a pin says whether its bundle takes the bridge', () => {
    const release = 'workspace-v10.5.0'
    expect(readPiHostBundlePin({ release, sha256, octyMachines: 1 })).toEqual({
      release,
      sha256,
      octyMachines: 1,
    })
    expect(readPiHostBundlePin({ release, sha256 })).toEqual({ release, sha256 })
    expect(readPiHostBundlePin({ release, sha256, octyMachines: 2 })).toBeNull()
    expect(
      resolvePiHostBundle(
        {
          ADEA_PI_HOST_BUNDLE: '/dev/pi-host.js',
          ADEA_PI_HOST_BUNDLE_SHA256: sha256,
          ADEA_PI_HOST_BUNDLE_OCTY_MACHINES: '1',
        },
        undefined,
        false
      )
    ).toEqual({ path: '/dev/pi-host.js', sha256, octyMachines: 1 })
  })

  test('only a host known to ask is trusted to have asked (adea#448)', () => {
    for (const release of ['workspace-v10.19.0', 'workspace-v10.20.1', 'workspace-v11.0.0'])
      expect(releaseAsksForOcty(release)).toBe(true)
    for (const release of ['workspace-v10.18.4', 'workspace-v9.99.0', '10.19.0', '', undefined])
      expect(releaseAsksForOcty(release)).toBe(false)
    // The bundle this app ships is one that asks.
    expect(resolvePiHostBundle({}, '/app/pi-host.js', true)?.octyApprovals).toBe(1)
    const named = (extra: Record<string, string>) =>
      resolvePiHostBundle(
        { ADEA_PI_HOST_BUNDLE: '/dev/pi-host.js', ADEA_PI_HOST_BUNDLE_SHA256: sha256, ...extra },
        undefined,
        false
      )?.octyApprovals
    expect(named({ ADEA_PI_HOST_BUNDLE_OCTY_MACHINES: '1' })).toBeUndefined()
    expect(named({ ADEA_PI_HOST_BUNDLE_OCTY_APPROVALS: '1' })).toBe(1)
    expect(named({ ADEA_PI_HOST_BUNDLE_SHA256: PI_HOST_BUNDLE_PIN!.sha256 })).toBe(1)
  })
})

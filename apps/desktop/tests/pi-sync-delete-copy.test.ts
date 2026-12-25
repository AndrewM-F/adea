// Deleting the synced copy, on a real device end of cloud sync over an in-memory Adea: this device
// deletes it, or finds that another one did. Either way nothing more is sent, what this device knew
// of the copy is forgotten, and no file of the person's is touched.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { SYNC_LOG_GENERATION } from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  adeaWorkspaceId,
  fakeServer,
  workspaceId,
} from '../../../packages/api-client/tests/unit/device-sync-fake-server'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  erasePiDeviceSync,
  startPiDeviceSync,
  type PiDeviceSyncInput,
} from '../shell/src/pi-device/sync'
import type { PiSyncCopyDeleted } from '../shell/src/pi-device/sync/surface'

const at = '2026-10-31T00:00:00.000Z'

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

/** Two devices of one workspace: the one that manages it and another. */
async function world() {
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-delete-'))
  const identities = {
    manager: derivePiDeviceIdentity(Buffer.alloc(32, 7)),
    other: derivePiDeviceIdentity(Buffer.alloc(32, 9)),
  }
  const keys = {
    manager: await relaySigningKeyPairFromSeed(
      'device',
      identities.manager.relaySecrets.signingSeed
    ),
    other: await relaySigningKeyPairFromSeed('device', identities.other.relaySecrets.signingSeed),
  }
  const entry = (name: 'manager' | 'other') => ({
    senderKeyId: keys[name].keyId,
    kind: 'device' as const,
    principalId: 'user:user-1',
    deviceId: `rnr_${name}`,
    signingPublicKey: keys[name].publicKey,
    approvedAt: at,
  })
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 1,
      issuedAt: at,
      primaryDeviceId: 'rnr_manager',
      primarySigningKeyId: keys.manager.keyId,
      entries: [entry('manager'), entry('other')],
    },
    keys.manager
  )
  const server = fakeServer(keyring, () => new Date())
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input))
    if (pathname.endsWith('/relay/keyring')) return Response.json({ keyring })
    if (pathname.includes('/relay/content-keys/')) return Response.json({ wraps: [] })
    return server.fetch(input, init)
  }) as typeof fetch
  const device = (name: 'manager' | 'other', onCopyDeleted?: PiSyncCopyDeleted) => {
    const home = join(directory, name)
    const artifactsRoot = join(home, 'Artifacts')
    mkdirSync(artifactsRoot, { recursive: true })
    const logs: string[] = []
    // The manager made the first content key before.
    writeFileSync(
      join(home, 'ws.keyring.json.content-keys.json'),
      JSON.stringify({ ckv: 1, rotatedAt: at, revokedKeyIds: [], wrapped: {} })
    )
    const input: PiDeviceSyncInput = {
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      session: { sessionId: 'session-1', credential: 'credential-1' } as never,
      workspaceId: adeaWorkspaceId,
      pairing: {
        runtimeNodeId: 'node-1',
        runtimeNodeRefId: `rnr_${name}`,
        assertionIssuer: 'https://runtime-nodes.adea.invalid/node',
        keyId: 'key-1',
        controlPlaneWorkspaceId: workspaceId,
        relay: {
          principalId: 'user:user-1',
          primaryDeviceId: 'rnr_manager',
          primarySigningPublicKey: keys.manager.publicKey,
        },
      },
      identity: identities[name],
      statePath: join(home, 'ws.keyring.json'),
      dataDir: home,
      kinds: { chats: false, agents: false, artifacts: true },
      artifactsRoot,
      fetchImpl,
      log: (code) => logs.push(code),
      environment: {},
      ...(onCopyDeleted ? { onCopyDeleted } : {}),
    }
    return {
      input,
      artifactsRoot,
      logs,
      /** The files this device keeps about the copy; its keys and keyring are not among them. */
      kept: () =>
        readdirSync(join(home, 'components', 'pi-sync')).filter(
          (file) => !file.includes('wraps') && !file.includes('keys')
        ),
    }
  }
  return { server, device }
}

test('the manager deletes the copy: everything stored is gone, its files stay, and a new copy is whole', async () => {
  const w = await world()
  const { input, artifactsRoot, kept, logs } = w.device('manager')
  writeFileSync(join(artifactsRoot, 'plan.md'), 'the plan')
  const sync = startPiDeviceSync(input)
  await until(() => sync.status?.().state === 'synced', 'the first copy')
  expect(logs).toEqual([])
  expect(w.server.log).toHaveLength(1)
  sync.stop()
  expect(await erasePiDeviceSync(input)).toBe('deleted')
  expect(w.server.log).toEqual([])
  expect(w.server.objects.size).toBe(0)
  expect(kept()).toEqual([])
  expect(readFileSync(join(artifactsRoot, 'plan.md'), 'utf8')).toBe('the plan')
  // On again: the same file is sent again, and nothing calls the copy deleted.
  const again = startPiDeviceSync(input)
  await until(() => again.status?.().state === 'synced', 'the new copy')
  expect(w.server.log.map((entry) => entry.seq)).toEqual([SYNC_LOG_GENERATION + 1])
  again.stop()
})

test('a device that does not manage the workspace deletes nothing, and a refusal forgets nothing', async () => {
  const w = await world()
  const manager = w.device('manager')
  writeFileSync(join(manager.artifactsRoot, 'plan.md'), 'the plan')
  const sync = startPiDeviceSync(manager.input)
  await until(() => sync.status?.().state === 'synced', 'the copy')
  sync.stop()
  expect(await erasePiDeviceSync(w.device('other').input)).toBe('not_manager')
  const before = manager.kept()
  w.server.fail(503, 'SYNC_UNAVAILABLE')
  expect(await erasePiDeviceSync(manager.input).catch((error: Error) => error.message)).toBe(
    'SYNC_UNAVAILABLE'
  )
  expect(w.server.log).toHaveLength(1)
  expect(manager.kept()).toEqual(before)
})

test.each(['off', 'restart'] as const)('a copy found deleted: %s', async (answer) => {
  const w = await world()
  const found: boolean[] = []
  const device = w.device('manager', ({ first }) => {
    found.push(first)
    return answer
  })
  writeFileSync(join(device.artifactsRoot, 'plan.md'), 'the plan')
  const sync = startPiDeviceSync(device.input)
  await until(() => sync.status?.().state === 'synced', 'the copy')
  // Deleted elsewhere, with something new waiting here.
  w.server.erase()
  writeFileSync(join(device.artifactsRoot, 'later.md'), 'later')
  await sync.syncNow?.()
  await until(() => found.length === 1, 'the news')
  expect(found).toEqual([false])
  if (answer === 'off') {
    await until(() => sync.status?.().state === 'stopped', 'the stop')
    expect(w.server.log).toEqual([])
    expect(w.server.objects.size).toBe(0)
    expect(device.kept()).toEqual([])
  } else {
    await until(() => sync.status?.().state === 'synced', 'the new copy')
    expect(w.server.log).toHaveLength(2)
  }
  expect(readdirSync(device.artifactsRoot).toSorted()).toEqual(['later.md', 'plan.md'])
  sync.stop()
})

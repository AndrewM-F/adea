// Who can control this machine names its account peers: a machine by the name the person gave it,
// a session by whose it is, instead of the key code the grant was first listed under.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  MEMBER_SESSION_LABEL,
  nameControlGrants,
  OWN_SESSION_LABEL,
} from '../shell/src/pi-device/control-grant-names'
import { controlGrantsPath, createControlGrantStore } from '../shell/src/pi-device/control-grants'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'adea-grant-names-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return createControlGrantStore({
    path: controlGrantsPath(dir),
    now: () => new Date('2026-12-11T10:00:00.000Z'),
  })
}

const grant = (senderKeyId: string, peerLabel: string, workspaceId = 'ws') => ({
  peerId: `key:${senderKeyId}`,
  peerLabel,
  workspaceId,
  access: 'full' as const,
  direction: 'it-controls-this' as const,
  via: 'account' as const,
})

const keyring = {
  entries: [
    { senderKeyId: 'dpk_1', kind: 'device', principalId: 'user:1', deviceId: 'dev-omarchy' },
    { senderKeyId: 'spk_own', kind: 'session', principalId: 'user:1' },
    { senderKeyId: 'spk_member', kind: 'session', principalId: 'user:2' },
  ],
} as unknown as AuthorizedSenderKeyring

test('names machines by their device name and sessions by whose they are', async () => {
  const grants = store()
  grants.grant(grant('dpk_1', 'Machine 7K2Q-AB12'))
  grants.grant(grant('spk_own', 'Session 9XYZ-0001'))
  grants.grant(grant('spk_member', 'Session 9XYZ-0002'))
  // Another workspace's grant is left alone.
  grants.grant(grant('dpk_1', 'Machine 7K2Q-AB12', 'other'))
  const named = await nameControlGrants({
    store: grants,
    workspaceId: 'ws',
    keyring,
    principalId: 'user:1',
    deviceName: async (deviceId) => (deviceId === 'dev-omarchy' ? 'omarchy' : undefined),
  })
  expect(named).toBe(3)
  const labels = grants
    .list()
    .map((entry) => [entry.workspaceId, entry.peerLabel, entry.peerKind] as const)
  expect(labels).toEqual([
    ['ws', 'omarchy', 'machine'],
    ['ws', OWN_SESSION_LABEL, 'session'],
    ['ws', MEMBER_SESSION_LABEL, 'session'],
    ['other', 'Machine 7K2Q-AB12', undefined],
  ])
  // A second pass has nothing left to name.
  expect(
    await nameControlGrants({
      store: grants,
      workspaceId: 'ws',
      keyring,
      principalId: 'user:1',
      deviceName: async () => 'renamed',
    })
  ).toBe(0)
})

test('keeps a label the person already reads, and the code when the machine has no name', async () => {
  const grants = store()
  grants.grant(grant('dpk_1', 'Machine 7K2Q-AB12'))
  await nameControlGrants({
    store: grants,
    workspaceId: 'ws',
    keyring,
    principalId: 'user:1',
    deviceName: async () => {
      throw new Error('offline')
    },
  })
  expect(grants.list()[0]).toMatchObject({ peerLabel: 'Machine 7K2Q-AB12', peerKind: 'machine' })
})

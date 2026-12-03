import { describe, expect, test } from 'bun:test'

import { remoteMachines, seenAgo } from '../src/lib/remote-machines'

const node = (overrides: Record<string, unknown> = {}) => ({
  id: 'rn_1',
  controlPlaneRuntimeNodeRefId: 'rnr_01J0000000000000000000000A',
  displayName: 'MacBook Pro',
  pairingState: 'paired',
  platform: 'macOS',
  softwareVersion: '0.124.0',
  lastSeenAt: '2026-11-13T01:00:00.000Z',
  ...overrides,
})

const workspace = { id: 'wsp_1', name: 'Personal' }

describe('remote machines', () => {
  test('joins presence by relay device id and puts online machines first', () => {
    const machines = remoteMachines([
      {
        workspace,
        nodes: [
          node({ id: 'rn_a', displayName: 'Studio', controlPlaneRuntimeNodeRefId: 'rnr_A' }),
          node({ id: 'rn_b', displayName: 'Air', controlPlaneRuntimeNodeRefId: 'rnr_B' }),
          node({ id: 'rn_c', displayName: 'Old', pairingState: 'revoked' }),
        ],
        presence: [
          { deviceId: 'rnr_A', online: true, lastSeenAt: '2026-11-13T03:00:00.000Z' },
          { deviceId: 'rnr_B', online: false, lastSeenAt: '2026-11-13T02:00:00.000Z' },
        ],
      },
    ])
    expect(machines.map((machine) => [machine.name, machine.state])).toEqual([
      ['Studio', 'online'],
      ['Air', 'offline'],
      ['Old', 'revoked'],
    ])
    expect(machines[1]!.lastSeenAt).toBe('2026-11-13T02:00:00.000Z')
    expect(machines[2]!.lastSeenAt).toBe('2026-11-13T01:00:00.000Z')
    expect(machines[0]!.workspaceName).toBe('Personal')
  })

  test('a revoked machine reads as revoked and a pending one as unpaired, whatever the relay says', () => {
    const machines = remoteMachines([
      {
        workspace,
        nodes: [
          node({ id: 'rn_r', displayName: 'Gone', pairingState: 'revoked' }),
          node({ id: 'rn_p', displayName: 'New', pairingState: 'pending' }),
        ],
        presence: [{ deviceId: 'rnr_01J0000000000000000000000A', online: true, lastSeenAt: null }],
      },
    ])
    expect(machines.map((machine) => [machine.name, machine.state])).toEqual([
      ['New', 'unpaired'],
      ['Gone', 'revoked'],
    ])
  })

  test('a machine with no relay id or no presence is offline, never online', () => {
    const machines = remoteMachines([
      {
        workspace,
        nodes: [node({ controlPlaneRuntimeNodeRefId: null })],
        presence: [{ deviceId: 'rnr_01J0000000000000000000000A', online: true, lastSeenAt: null }],
      },
    ])
    expect(machines[0]!.state).toBe('offline')
  })

  test('lists a node shared into two workspaces once', () => {
    const machines = remoteMachines([
      { workspace, nodes: [node()], presence: [] },
      { workspace: { id: 'wsp_2', name: 'Team' }, nodes: [node()], presence: [] },
    ])
    expect(machines).toHaveLength(1)
  })
})

describe('seen ago', () => {
  const now = Date.parse('2026-11-13T03:00:00.000Z')
  test('reads short relative times', () => {
    expect(seenAgo('2026-11-13T02:59:40.000Z', now)).toBe('just now')
    expect(seenAgo('2026-11-13T02:55:00.000Z', now)).toBe('5 min. ago')
    expect(seenAgo('2026-11-13T00:00:00.000Z', now)).toBe('3 hr. ago')
    expect(seenAgo('2026-11-10T03:00:00.000Z', now)).toBe('3 days ago')
  })
  test('has nothing to say without a valid time', () => {
    expect(seenAgo(null, now)).toBeNull()
    expect(seenAgo('soon', now)).toBeNull()
  })
})

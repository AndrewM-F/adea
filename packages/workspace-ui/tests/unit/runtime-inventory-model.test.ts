import { expect, test } from 'bun:test'
import type { ApiRuntimeConnection } from '@adea-ai/api-client'
import {
  connectionFreshness,
  conservativeNodeProof,
  nodeProofState,
  runtimeInventoryLoadNotice,
  runtimeInspectionState,
  runtimeNodeApproval,
  runtimeNodeStatus,
} from '../../src/runtime-inventory-model'

const now = Date.parse('2026-10-07T12:00:00.000Z')
const freshness = { state: 'fresh', observedAt: new Date(now).toISOString() } as const
const connection = {
  freshness,
  observedAt: freshness.observedAt,
  eligibility: { state: 'eligible' },
} as ApiRuntimeConnection

test('an aging inventory never continues to present fresh eligibility', () => {
  expect(connectionFreshness(connection, now)).toBe('fresh')
  expect(connectionFreshness(connection, now + 300_001)).toBe('stale')
  expect(
    runtimeInspectionState(
      connection,
      { pairingState: 'paired', health: 'healthy', lastProofAt: freshness.observedAt },
      now + 300_001
    )
  ).toBe('Refresh required')
  expect(
    connectionFreshness({ ...connection, freshness: { ...freshness, state: 'stale' } }, now)
  ).toBe('stale')
  expect(
    connectionFreshness(
      { ...connection, freshness: { ...freshness, expiresAt: freshness.observedAt } },
      now
    )
  ).toBe('expired')
  for (const observedAt of ['invalid', new Date(now + 1).toISOString()])
    expect(
      connectionFreshness({ ...connection, freshness: { ...freshness, observedAt } }, now)
    ).toBe('unknown')
})

test('registration, proof and reported connection eligibility remain separate', () => {
  const node = {
    pairingState: 'paired',
    health: 'healthy',
    lastProofAt: freshness.observedAt,
  } as const
  expect(nodeProofState(node, now)).toBe('Recent proof')
  expect(nodeProofState(node, now + 300_001)).toBe('Stale proof')
  expect(nodeProofState({ ...node, lastProofAt: null }, now)).toBe('Proof unknown')
  expect(nodeProofState({ ...node, lastProofAt: new Date(now + 1).toISOString() }, now)).toBe(
    'Proof unknown'
  )
  expect(runtimeInspectionState(connection, node, now)).toBe('Reported eligible')
  expect(
    runtimeInspectionState(
      connection,
      conservativeNodeProof(node, { ...node, pairingState: 'revoked' }, now),
      now
    )
  ).toBe('Host revoked')
  expect(nodeProofState(conservativeNodeProof(node, { ...node, health: 'stale' }, now), now)).toBe(
    'Stale proof'
  )
  expect(runtimeInspectionState(connection, { ...node, pairingState: 'revoked' }, now)).toBe(
    'Host revoked'
  )
  expect(
    runtimeInspectionState(
      {
        ...connection,
        eligibility: { state: 'ineligible', reasons: [], degradations: [], remediation: [] },
      },
      node,
      now
    )
  ).toBe('Reported ineligible')
})

test('either future-dated registration proof keeps the combined observation unknown', () => {
  const recent = {
    pairingState: 'paired',
    health: 'healthy',
    lastProofAt: freshness.observedAt,
  } as const
  const future = { ...recent, lastProofAt: new Date(now + 1).toISOString() }
  for (const [first, second] of [
    [recent, future],
    [future, recent],
  ]) {
    expect(nodeProofState(conservativeNodeProof(first!, second!, now), now)).toBe('Proof unknown')
  }
})

test('inventory errors use fixed actionable text without exposing server content', () => {
  expect(runtimeInventoryLoadNotice({ status: 403, message: 'secret canary' })).toContain(
    'Owners and admins'
  )
  expect(runtimeInventoryLoadNotice({ status: 401 })).toContain('sign in again')
  expect(runtimeInventoryLoadNotice({ status: 503 })).toContain('unavailable')
  expect(runtimeInventoryLoadNotice({ status: 500, message: 'secret canary' })).not.toContain(
    'canary'
  )
})

test('machine approval matches the registered device and preserves a revocation', () => {
  const node = { pairingState: 'paired', controlPlaneRuntimeNodeRefId: 'device-a' } as const
  const machine = {
    runtimeNodeId: 'node-a',
    deviceId: 'device-a',
    name: 'Desk',
    manager: true,
    state: 'online',
    lastSeenAt: null,
  } as const
  expect(runtimeNodeApproval(node, machine).label).toBe('Approved and online')
  expect(runtimeNodeApproval(node, { ...machine, state: 'offline' }).label).toBe(
    'Approved · offline'
  )
  expect(runtimeNodeApproval(node, { ...machine, state: 'not_approved' }).label).toBe(
    'Paired, waiting for approval'
  )
  expect(runtimeNodeApproval(node, { ...machine, state: 'revoked' }).label).toBe('Revoked')
  expect(runtimeNodeApproval({ ...node, pairingState: 'revoked' }, machine).label).toBe('Revoked')
  expect(runtimeNodeApproval(node, { ...machine, deviceId: 'device-b' }).label).toBe(
    'Paired · approval status unavailable'
  )
  expect(runtimeNodeApproval(node, undefined).label).toBe('Paired · approval status unavailable')
  expect(runtimeNodeApproval(node, { ...machine, state: 'not_approved' }, true).label).toBe(
    'Denied'
  )
  expect(runtimeNodeApproval(node, machine, true).label).toBe('Approved and online')
  expect(runtimeNodeApproval(node, { ...machine, state: 'revoked' }, true).label).toBe('Revoked')
})

const presence = (state: string) => ({ deviceId: 'rnr_1', state }) as never

test('Your machines names each machine’s status in one chip, dimming the ones that cannot run', () => {
  const node = { pairingState: 'paired', controlPlaneRuntimeNodeRefId: 'rnr_1' } as const
  expect(runtimeNodeStatus(node, undefined)).toEqual({ label: 'Paired', tone: 'info', off: false })
  expect(runtimeNodeStatus(node, presence('online'))).toMatchObject({ label: 'Online', off: false })
  expect(runtimeNodeStatus(node, presence('offline'))).toMatchObject({
    label: 'Offline',
    off: true,
  })
  expect(runtimeNodeStatus(node, presence('not_approved'))).toMatchObject({
    label: 'Waiting for approval',
  })
  expect(runtimeNodeStatus(node, presence('not_approved'), true)).toMatchObject({ label: 'Denied' })
  expect(runtimeNodeStatus({ ...node, pairingState: 'revoked' }, undefined)).toMatchObject({
    label: 'Revoked',
    off: true,
  })
  // Another machine's presence says nothing about this one.
  expect(runtimeNodeStatus(node, { deviceId: 'rnr_2', state: 'online' } as never).label).toBe(
    'Paired'
  )
})

import { expect, test } from 'bun:test'
import {
  LEAD_TURN_DIAGNOSTICS_GLOBAL,
  leadTurnRoute,
  publishLeadTurnDiagnostics,
  sentPrepareSkip,
} from '../../src/lead-turn-diagnostics'
import { flush } from 'solid-js'
import { publishMachineSelection } from '../../src/machine-selection'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'

const client = (local: boolean, drivers: boolean) => ({
  hasLocalAgent: () => local,
  hasMachineLeadTurns: () => drivers,
})

test('the route names where a prepare would go (adea#454)', () => {
  publishMachineSelection('w-route', {
    machines: [],
    choice: {
      machine: { deviceId: 'rnr_mac', name: 'Mac', state: 'online' },
      reason: 'this_machine',
    } as never,
  })
  flush()
  expect(leadTurnRoute(client(false, true), 'w-route')).toMatchObject({
    route: 'relay',
    machineChoice: 'this_machine',
    machine: { name: 'Mac', deviceId: 'rnr_mac', state: 'online' },
  })
  expect(leadTurnRoute(client(false, false), 'w-route').route).toBe('none')
  expect(leadTurnRoute(client(true, true), 'w-route').route).toBe('local')
  expect(leadTurnRoute(client(true, false), 'w-route').route).toBe('local_unconnected')
  expect(leadTurnRoute({}, 'w-route').route).toBe('unknown')
})

test('diagnostics are published per workspace and taken back', () => {
  const unpublish = publishLeadTurnDiagnostics('w-diag', () => ({ state: 'blocked' }))
  const all = (globalThis as unknown as Record<string, Record<string, () => unknown>>)[
    LEAD_TURN_DIAGNOSTICS_GLOBAL
  ]
  expect(all?.['w-diag']?.()).toEqual({ state: 'blocked' })
  unpublish()
  expect(all?.['w-diag']).toBeUndefined()
})

test('a sent turn not prepared by itself names why', () => {
  const turn = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'i-1',
    messageId: 'm-1',
    state: 'blocked',
    availability: 'available',
  } as ApiLeadTurnStatus
  const view = {
    turn,
    funding: null,
    loading: false,
    busy: false,
    cursor: 0,
    notice: null,
    requiresNewAdmission: false,
    lastRefusal: null,
  }
  expect(sentPrepareSkip(view, 'i-1', false)).toBeNull()
  expect(sentPrepareSkip(view, 'i-1', true)).toBe('SENT_SKIPPED_ALREADY_TRIED')
  expect(sentPrepareSkip(view, 'i-2', false)).toBe('SENT_SKIPPED_OTHER_TURN_SHOWN')
  expect(sentPrepareSkip({ ...view, loading: true }, 'i-1', false)).toBe('SENT_SKIPPED_LOADING')
  expect(sentPrepareSkip({ ...view, setupFailure: 'X_Y' }, 'i-1', false)).toBe(
    'SENT_SKIPPED_SETUP_FAILURE'
  )
  expect(sentPrepareSkip({ ...view, turn: { ...turn, state: 'prepared' } }, 'i-1', false)).toBe(
    'SENT_SKIPPED_STATE_PREPARED'
  )
})

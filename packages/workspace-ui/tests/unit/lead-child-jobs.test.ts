import { describe, expect, test } from 'bun:test'
import type { ApiLeadTurnChild } from '@adea-ai/api-client'
import {
  leadChildCancelMessage,
  leadChildJobRows,
  leadChildJobsRead,
} from '../../src/lead-child-jobs-state'

const child = (overrides: Partial<ApiLeadTurnChild> = {}): ApiLeadTurnChild => ({
  delegationId: `dlg_${'0'.repeat(26)}`,
  childExecutionId: `exe_${'1'.repeat(26)}`,
  role: 'researcher',
  state: 'running',
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-10-17T00:00:00Z',
  updatedAt: '2026-10-17T00:01:00Z',
  revision: 1,
  ...overrides,
})

describe('lead child job controls', () => {
  test('each live job has its own cancel; finished, stopping and in-flight jobs say why not', () => {
    const rows = leadChildJobRows(
      [
        child(),
        child({ delegationId: `dlg_${'1'.repeat(26)}`, state: 'completed' }),
        child({ delegationId: `dlg_${'2'.repeat(26)}`, stopRequested: true }),
        child({ delegationId: `dlg_${'3'.repeat(26)}`, state: 'awaiting_input' }),
      ],
      new Set([`dlg_${'3'.repeat(26)}`])
    )
    expect(rows.map((row) => row.cancel.available)).toEqual([true, false, false, false])
    expect(rows[1]!.cancel).toEqual({
      available: false,
      reason: 'This job is completed; there is nothing to cancel.',
    })
    expect(rows[2]!.cancel).toMatchObject({ reason: expect.stringContaining('pending') })
    expect(rows[3]!.cancel).toMatchObject({ reason: expect.stringContaining('in flight') })
  })

  test('a job is named by its title, and by its role when it has none', () => {
    const rows = leadChildJobRows(
      [child({ title: ' Check the docs ' }), child({ title: ' ' }), child()],
      new Set()
    )
    expect(rows.map((row) => row.name)).toEqual(['Check the docs', 'researcher', 'researcher'])
  })

  test("a job's own session rides on its row only once the machine reports one", () => {
    const rows = leadChildJobRows(
      [
        child({ runtimeSessionId: 'session-child' }),
        child({ delegationId: `dlg_${'1'.repeat(26)}` }),
      ],
      new Set()
    )
    expect(rows[0]!.runtimeSessionId).toBe('session-child')
    expect('runtimeSessionId' in rows[1]!).toBe(false)
  })

  test('an unavailable read carries no empty set', () => {
    expect(
      leadChildJobsRead({
        leadTurn: {} as never,
        childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' },
      })
    ).toEqual({
      availability: 'unavailable',
      message: 'Child jobs appear once the lead turn is running.',
    })
  })

  test('cancel outcomes are reported truthfully', () => {
    expect(
      leadChildCancelMessage('researcher', {
        availability: 'available',
        child: child({ stopRequested: true }),
        attributed: true,
      })
    ).toBe(
      'Cancellation of researcher is requested. It stays pending until the runtime confirms it.'
    )
    expect(
      leadChildCancelMessage('researcher', {
        availability: 'available',
        child: child({ state: 'cancelled' }),
        attributed: true,
      })
    ).toBe('researcher is cancelled. The lead and its other jobs keep running.')
    expect(
      leadChildCancelMessage('researcher', {
        availability: 'available',
        child: child({ state: 'completed' }),
        attributed: false,
      })
    ).toBe('researcher had already ended.')
    expect(
      leadChildCancelMessage('researcher', {
        availability: 'available',
        child: child({ stopRequested: true }),
        attributed: false,
      })
    ).toBe('researcher is already being cancelled by another request.')
    for (const outcome of [
      'request_failed' as const,
      { availability: 'unavailable' as const, reasonCode: 'OUTCOME_UNKNOWN' as const },
    ])
      expect(leadChildCancelMessage('researcher', outcome)).toContain('may have taken effect')
  })
})

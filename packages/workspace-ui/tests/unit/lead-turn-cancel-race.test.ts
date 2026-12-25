// The view re-reads a running turn every few seconds, so a Stop often lands while a read is out.
import { expect, test } from 'bun:test'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { createLeadTurnViewController, type LeadTurnPort } from '../../src/lead-turn-state'

const turn = (state: ApiLeadTurnStatus['state']) =>
  ({
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-1',
    messageId: 'message-1',
    state,
    availability: 'available',
    dispatchId: `dispatch_${'b'.repeat(32)}`,
  }) as ApiLeadTurnStatus

test('a read asked for before Stop cannot put a stopped turn back to running', async () => {
  const older = Promise.withResolvers<{ leadTurn: ApiLeadTurnStatus }>()
  let status: LeadTurnPort['status'] = () => older.promise
  let shown = turn('running')
  const controller = createLeadTurnViewController({
    scope: () => ({ workspaceId: 'w', channelId: 'c', audienceEpoch: 0 }),
    changed: () => undefined,
    port: {
      latest: async () => ({ leadTurn: shown }),
      status: (scope, intentId) => status(scope, intentId),
      progress: async () => ({ leadTurn: shown, events: [], nextSequence: 0 }) as never,
      funding: () => Promise.reject(new Error('unused')),
      start: () => Promise.reject(new Error('unused')),
      cancel: async () => ({ leadTurn: turn('cancelled') }),
    },
  })
  controller.reset(turn('running'))
  const reading = controller.refresh()
  expect(controller.view.loading).toBe(true)
  await controller.cancel()
  expect(controller.view.turn?.state).toBe('cancelled')

  older.resolve({ leadTurn: turn('running') })
  await reading
  expect(controller.view).toMatchObject({ busy: false, loading: false })
  expect(controller.view.turn?.state).toBe('cancelled')

  // Reads after the Stop still show what the machine says.
  shown = turn('timed_out')
  status = async () => ({ leadTurn: shown })
  await controller.refresh()
  expect(controller.view.turn?.state).toBe('timed_out')
})

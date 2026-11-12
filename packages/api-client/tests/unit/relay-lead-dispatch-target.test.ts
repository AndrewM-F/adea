// A lead turn's hand-off target reaches the Control Plane as the dispatch's `requestedTarget`
// (adea-ai/adea#4, control-plane!69): sent when the turn has one, omitted when it has none.
import { expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import type { ApiLeadTurnStatus } from '../../src/lead-turns'
import { createRelayLeadTurn } from '../../src/relay-lead-turn'

const workspaceId = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
const admittedAt = '2026-10-30T12:00:00.000Z'
const answer = (operation: string) => ({ operation, result: { signed: operation }, plaintext: 'p' })
const prepared: ApiLeadTurnStatus = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId: 'm',
  state: 'prepared',
  availability: 'available',
  executionId: 'exe',
  attemptId: 'att',
  selectionRef: 'msel',
  selectionRevision: 1,
  preparationRef: 'prep',
}

test("starting a turn dispatches it with the turn's hand-off target, and without one when it has none", async () => {
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if (path.endsWith('/relay-intent'))
      return {
        intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
        admittedAt,
      } as T
    return { leadTurn: prepared, method: init.method } as T
  }
  const asked: unknown[] = []
  const turn = createRelayLeadTurn({
    request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      funding: async () => ({ data: {}, answer: answer('model-selection.funding.get') }),
      dispatch: async (...args: unknown[]) => {
        asked.push(args)
        return { data: {}, answer: answer('pi-durable.lead.dispatch') }
      },
    } as never,
  })
  await turn.start(intentId, {
    ...prepared,
    handoffTarget: {
      runtimeSessionId: 'ses_01JABCDEF0123456789ABCDEFG',
      taskId: 'task-1',
      observedGeneration: 2,
    },
  })
  await turn.start(intentId, prepared)
  expect(asked).toEqual([
    [
      intentId,
      'prep',
      admittedAt,
      { sessionId: 'ses_01JABCDEF0123456789ABCDEFG', taskId: 'task-1', generation: 2 },
    ],
    [intentId, 'prep', admittedAt, undefined],
  ])
})

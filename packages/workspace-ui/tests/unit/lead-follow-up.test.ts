import { expect, test } from 'bun:test'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { steerLeadFollowUp } from '../../src/lead-follow-up'

const turn = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent-1',
  messageId: 'message-1',
  state: 'running',
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
} as ApiLeadTurnStatus & { dispatchId: string }
const submission = { bodyText: '  Use the blue one. ', idempotencyKey: 'send-1', artifactIds: [] }

test('only a running turn with a dispatch takes a follow-up', async () => {
  let calls = 0
  const client = {
    messageLeadTurn: async (_workspaceId: string, request: { requestId: string }) => {
      calls += 1
      return { outcome: 'delivered' as const, requestId: request.requestId }
    },
  }
  for (const shown of [
    { ...turn, state: 'prepared' as const },
    { ...turn, state: 'awaiting_input' as const },
    { ...turn, dispatchId: undefined },
    null,
  ])
    expect(await steerLeadFollowUp(client, 'wsp_1', shown, submission)).toBe(false)
  expect(calls).toBe(0)
})

test('a follow-up joins the running turn with a request id stable for its send', async () => {
  const seen: unknown[] = []
  const client = {
    messageLeadTurn: async (workspaceId: string, request: { requestId: string }) => {
      seen.push({ workspaceId, ...request })
      return { outcome: 'delivered' as const, requestId: request.requestId }
    },
  }
  expect(await steerLeadFollowUp(client, 'wsp_1', turn, submission)).toBe(true)
  expect(await steerLeadFollowUp(client, 'wsp_1', turn, submission)).toBe(true)
  expect(seen[0]).toMatchObject({
    workspaceId: 'wsp_1',
    dispatchId: turn.dispatchId,
    messageId: 'message-1',
    text: 'Use the blue one.',
  })
  expect((seen[0] as { requestId: string }).requestId).toMatch(/^pi-lead-message:[0-9a-f]{32}$/)
  expect((seen[1] as { requestId: string }).requestId).toBe(
    (seen[0] as { requestId: string }).requestId
  )
})

test('a follow-up the run does not take goes as its own turn', async () => {
  let calls = 0
  const refusing = {
    messageLeadTurn: async () => {
      calls += 1
      throw Object.assign(new Error('not running'), { code: 'PI_SESSION_NOT_RUNNING' })
    },
  }
  expect(await steerLeadFollowUp(refusing, 'wsp_1', turn, submission)).toBe(false)
  expect(calls).toBe(1)
  // Attachments, empty and over-long text are never steered: they need a turn of their own.
  for (const other of [
    { ...submission, artifactIds: ['art_1'] },
    { ...submission, bodyText: '   ' },
    { ...submission, bodyText: 'x'.repeat(8193) },
  ])
    expect(await steerLeadFollowUp(refusing, 'wsp_1', turn, other)).toBe(false)
  expect(calls).toBe(1)
})

test('a send the machine already took is not sent again as its own turn', async () => {
  const taken = {
    messageLeadTurn: async () => {
      throw Object.assign(new Error('conflict'), { code: 'PI_LEAD_COMMAND_CONFLICT' })
    },
  }
  expect(await steerLeadFollowUp(taken, 'wsp_1', turn, submission)).toBe(true)
})

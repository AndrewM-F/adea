import { expect, test } from 'bun:test'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { answerLeadFollowUp, steerLeadFollowUp } from '../../src/lead-follow-up'
import { typedQuestionAnswer } from '../../src/lead-turn-events'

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

test('the desktop bridge names the machine’s refusal only as the error’s message', async () => {
  const taken = {
    messageLeadTurn: async () => {
      throw new Error('PI_LEAD_COMMAND_CONFLICT')
    },
  }
  expect(await steerLeadFollowUp(taken, 'wsp_1', turn, submission)).toBe(true)
})

test('a steer whose answer was lost is asked again before it becomes a turn of its own', async () => {
  const asked: string[] = []
  const lost = (second: () => Promise<{ outcome: 'already_delivered'; requestId: string }>) => ({
    messageLeadTurn: async (_workspaceId: string, request: { requestId: string }) => {
      asked.push(request.requestId)
      if (asked.length === 1)
        // The relay sent it on, and no answer came back: the run may have taken it.
        throw Object.assign(new Error('RELAY_UNAVAILABLE'), { code: 'RELAY_UNAVAILABLE' })
      return second()
    },
  })
  const taken = lost(async () => ({ outcome: 'already_delivered', requestId: asked[0]! }))
  expect(await steerLeadFollowUp(taken, 'wsp_1', turn, submission)).toBe(true)
  // The very same request, so a run that took the first one does not take it twice.
  expect(asked).toHaveLength(2)
  expect(asked[1]).toBe(asked[0]!)

  // The run ended meanwhile and never took it: it goes as its own turn.
  asked.length = 0
  const ended = lost(async () => {
    throw Object.assign(new Error('not running'), { code: 'PI_SESSION_NOT_RUNNING' })
  })
  expect(await steerLeadFollowUp(ended, 'wsp_1', turn, submission)).toBe(false)
  expect(asked).toHaveLength(2)
})

test('a steer whose answer is lost twice is not known to be refused, so it fails', async () => {
  const lost = {
    messageLeadTurn: async () => {
      throw new Error('RELAY_UNAVAILABLE')
    },
  }
  // The run may have it: as a turn of its own it would be answered twice.
  await expect(steerLeadFollowUp(lost, 'wsp_1', turn, submission)).rejects.toThrow(
    'RELAY_UNAVAILABLE'
  )
})

const refused = (code: string) => Object.assign(new Error(code), { code })

test('a machine that could not be asked again does not make a lost steer a refused one', async () => {
  for (const code of ['RELAY_DEVICE_OFFLINE', 'RATE_LIMITED', 'RELAY_KEYRING_STALE']) {
    let asked = 0
    const client = {
      messageLeadTurn: async () => {
        asked += 1
        throw refused(asked === 1 ? 'RELAY_UNAVAILABLE' : code)
      },
    }
    await expect(steerLeadFollowUp(client, 'wsp_1', turn, submission)).rejects.toThrow(code)
    expect(asked).toBe(2)
    // Nor when the person sends the kept draft again and the machine is still away.
    await expect(steerLeadFollowUp(client, 'wsp_1', turn, submission, true)).rejects.toThrow(code)
  }
  // A first send refused as offline never went out: it goes as its own turn, which waits.
  const offline = {
    messageLeadTurn: async () => {
      throw refused('RELAY_DEVICE_OFFLINE')
    },
  }
  expect(await steerLeadFollowUp(offline, 'wsp_1', turn, submission)).toBe(false)
})

test('an answer lost without a code is not taken for a refusal', async () => {
  let taken = 0
  const client = {
    messageLeadTurn: async () => {
      taken += 1
      throw new TypeError('Failed to fetch')
    },
  }
  await expect(steerLeadFollowUp(client, 'wsp_1', turn, submission)).rejects.toThrow()
  expect(taken).toBe(2)
})

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const asked = (questions: unknown[], eligible = true) => ({
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility: eligible
      ? { eligible: true, command: 'pi-durable.lead.question-answer' }
      : { eligible: false, reason: 'response_unavailable' },
    questions,
  },
})
const color = { id: 'color', prompt: 'Which color?', required: true, kind: 'text' }
const size = {
  id: 'size',
  prompt: 'Which size?',
  required: true,
  kind: 'choice',
  multiple: false,
  options: [
    { id: 's', label: 'Small' },
    { id: 'l', label: 'Large' },
  ],
}
const read = (events: unknown[], text: string) =>
  typedQuestionAnswer(events as never, text)?.answers

test('a typed message is read as the answer only to the one question it fits', () => {
  expect(read([asked([color])], ' blue ')).toEqual([{ questionId: 'color', text: 'blue' }])
  expect(read([asked([size])], 'large')).toEqual([{ questionId: 'size', optionIds: ['l'] }])
  expect(read([asked([size])], '1')).toEqual([{ questionId: 'size', optionIds: ['s'] }])
  expect(read([asked([size])], '3')).toBeUndefined()
  expect(read([asked([size])], 'whatever fits')).toBeUndefined()
  expect(read([asked([color, size])], 'blue')).toBeUndefined()
  expect(read([asked([color], false)], 'blue')).toBeUndefined()
  expect(
    read([asked([color]), { kind: 'question.resolved', payload: { requestId: REQUEST } }], 'blue')
  ).toBeUndefined()
  expect(read([], 'blue')).toBeUndefined()
})

test('a message to a turn that waits on a question answers it, on any page of its events', async () => {
  const waiting = { ...turn, state: 'awaiting_input' as const }
  const sent: unknown[] = []
  let refusal: string[] = []
  const client = {
    leadTurnEvents: () => ({
      events: async (afterSeq: number) =>
        afterSeq === 0
          ? { events: [{ kind: 'text', payload: {} }], nextSeq: 1, complete: false }
          : { events: afterSeq === 1 ? [asked([color])] : [], nextSeq: 2, complete: false },
    }),
    answerLeadQuestion: async (...args: unknown[]) => {
      sent.push(args)
      const code = refusal.shift()
      if (code) throw Object.assign(new Error(code), { code })
      return {}
    },
  } as never
  expect(await answerLeadFollowUp(client, 'wsp_1', turn, submission)).toBe(false)
  expect(
    await answerLeadFollowUp(client, 'wsp_1', waiting, { ...submission, artifactIds: ['a'] })
  ).toBe(false)
  expect(sent).toEqual([])
  expect(await answerLeadFollowUp(client, 'wsp_1', waiting, submission)).toBe(true)
  expect(sent).toEqual([
    [
      'wsp_1',
      {
        dispatchId: turn.dispatchId,
        messageId: turn.messageId,
        requestId: REQUEST,
        answers: [{ questionId: 'color', text: 'Use the blue one.' }],
        question: asked([color]).payload,
      },
    ],
  ])
  // Closed meanwhile: the message goes as a turn of its own.
  refusal = ['PI_QUESTION_NOT_PENDING']
  expect(await answerLeadFollowUp(client, 'wsp_1', waiting, submission)).toBe(false)
  // Lost once: asked again. Lost twice: the send fails and keeps the message.
  refusal = ['RELAY_UNAVAILABLE']
  expect(await answerLeadFollowUp(client, 'wsp_1', waiting, submission)).toBe(true)
  refusal = ['RELAY_UNAVAILABLE', 'RELAY_UNAVAILABLE']
  await expect(answerLeadFollowUp(client, 'wsp_1', waiting, submission)).rejects.toThrow()
})

import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { buildChatTurns, type ChatTurnQuestion } from '../src/chat/model/turns'
import { projectTranscriptEvents } from '../src/chat/presentation'
import { fixtureEvent } from '../src/chat/visual-fixture-data'

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const eligible = { eligible: true, command: 'pi-durable.lead.question-answer' } as const

const asked = (questions: unknown, eligibility: unknown = eligible): RuntimeEvent => ({
  ...fixtureEvent('1', 'question.requested', {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility,
    questions,
  }),
  classification: 'workspace_private',
})

const interaction = (event: RuntimeEvent) => projectTranscriptEvents([event])[0]!.interaction

test("a structured question carries its questions, options and the host's eligibility", () => {
  const result = interaction(
    asked([
      {
        id: 'scope',
        prompt: 'Which scope?',
        required: true,
        kind: 'choice',
        multiple: false,
        options: [
          { id: 'all', label: 'Everything', description: 'Every package' },
          { id: 'ui', label: 'UI only' },
        ],
      },
      { id: 'note', prompt: 'Anything else?', required: false, kind: 'text' },
    ])
  )
  expect(result).toEqual({
    phase: 'requested',
    requestId: REQUEST,
    responseAvailable: true,
    questions: {
      incomplete: false,
      items: [
        {
          id: 'scope',
          prompt: 'Which scope?',
          required: true,
          choice: {
            multiple: false,
            options: [
              { id: 'all', label: 'Everything', description: 'Every package' },
              { id: 'ui', label: 'UI only' },
            ],
          },
        },
        { id: 'note', prompt: 'Anything else?', required: false },
      ],
    },
  })
})

test('an ineligible question says so, and its wording is redacted for display', () => {
  const result = interaction(
    asked([{ id: 'key', prompt: 'Use token sk-abcdefghijklmnop?', required: true, kind: 'text' }], {
      eligible: false,
      reason: 'response_unavailable',
    })
  )
  expect(result).toMatchObject({ phase: 'requested', responseAvailable: false })
  if (result?.phase !== 'requested') throw new Error('expected a request')
  expect(result.questions?.items[0]?.prompt).toBe('Use token [secret redacted]?')
  expect(result.questions?.incomplete).toBe(false)
})

test('a prompt that is blank once trimmed is incomplete, so it cannot be answered', () => {
  const result = interaction(asked([{ id: 'q', prompt: '   ', required: true, kind: 'text' }]))
  if (result?.phase !== 'requested') throw new Error('expected a request')
  expect(result.questions?.incomplete).toBe(true)
})

test('the answer that resolves a structured question settles its entry', () => {
  const request = asked([{ id: 'q', prompt: 'Ship it?', required: true, kind: 'text' }])
  const resolved: RuntimeEvent = {
    ...fixtureEvent('2', 'question.resolved', {
      schemaVersion: 1,
      requestId: REQUEST,
      requestEventId: request.eventId,
      decision: 'answered',
      answers: [{ questionId: 'q', text: 'Yes' }],
    }),
    classification: 'workspace_private',
  }
  const { turns } = buildChatTurns(projectTranscriptEvents([request, resolved]))
  const entry = turns[0]!.entries[0] as ChatTurnQuestion
  expect(entry.type).toBe('question')
  expect(entry.outcome?.decision).toBe('answered')
})

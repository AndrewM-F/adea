import { describe, expect, test } from 'bun:test'
import { parseLeadTurnMode } from '../src/server/lead-turn-request'
import { sealedBody } from './fixtures/sealed-body'

const prompt = sealedBody('Question', 'prompt')

describe('explicit lead-turn admission request', () => {
  test('history requests retain their direct-session and execution references', () => {
    expect(
      parseLeadTurnMode({ ...sealedBody('User message'), externalSessionRef: 'canonical-session' })
    ).toBe('history')
    expect(parseLeadTurnMode({ executionRef: 'historical-execution' })).toBe('history')
  })
  test('requested role refs require explicit lead admission', () => {
    const requestedModelSelections = {
      lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 },
    }
    expect(parseLeadTurnMode({ ...prompt, requestedModelSelections })).toBeNull()
    expect(parseLeadTurnMode({ leadTurn: true, ...prompt, requestedModelSelections })).toBe('lead')
  })
  test('a requested payer requires explicit lead admission', () => {
    const requestedPayer = { fundingSource: 'byo_api' }
    expect(parseLeadTurnMode({ ...prompt, requestedPayer })).toBeNull()
    expect(parseLeadTurnMode({ leadTurn: true, ...prompt, requestedPayer })).toBe('lead')
  })
  test('only true opts in and only canonical message content is accepted', () => {
    expect(parseLeadTurnMode({ leadTurn: true, ...prompt, mentions: [], artifactIds: [] })).toBe(
      'lead'
    )
    // A prompt arrives sealed; plain text is not message content Adea accepts.
    expect(parseLeadTurnMode({ leadTurn: true, bodyText: 'User message' })).toBeNull()
    for (const value of [false, null, 'true', 1])
      expect(parseLeadTurnMode({ leadTurn: value })).toBeNull()
    for (const key of [
      'executionRef',
      'externalSessionRef',
      'taskId',
      'replyToMessageId',
      'threadRootMessageId',
      'principalId',
      'provider',
      'credentialRef',
      'selection',
      'runtimeSessionId',
    ]) {
      expect(parseLeadTurnMode({ leadTurn: true, ...prompt, [key]: 'caller-value' })).toBeNull()
    }
  })
})

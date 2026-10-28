import { describe, expect, test } from 'bun:test'
import { decodeDevReply, decodeTerminalRecord } from '../src/dev-runtime'
import { decodeTerminalListReply, decodeTerminalRecordAt } from '../src/dev-runtime-terminal'

const id = '00000000-0000-4000-8000-000000000001'
const now = '2026-09-27T20:00:00.000Z'
const terminal = {
  id,
  scope: { accountId: id, workspaceId: id, runtimeNodeId: id },
  runtimeSessionId: id,
  worktreeId: id,
  sidecarId: 'sidecar',
  processRecordId: 'process',
  state: 'running',
  health: 'healthy',
  lastSeq: '33',
  generation: 12,
}
const reply = {
  schemaVersion: 1,
  operation: 'dev.terminal.list',
  requestId: id,
  ok: true,
  observedAt: now,
  value: { items: [terminal], observedAt: now },
}
function outcome(decode: (value: unknown) => unknown, value: unknown) {
  try {
    return { value: decode(value) }
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }
}

describe('narrow terminal list decoder', () => {
  test('matches the generic reply decoder on valid and malformed list envelopes', () => {
    const cases: unknown[] = [
      reply,
      { ...reply, value: { ...reply.value, nextCursor: 'next' } },
      { ...reply, value: { ...reply.value, items: [] } },
      { ...reply, schemaVersion: 2 },
      { ...reply, requestId: 'invalid' },
      { ...reply, observedAt: 'invalid' },
      { ...reply, unexpected: true },
      { ...reply, value: { ...reply.value, items: [terminal, { ...terminal, generation: -1 }] } },
      { ...reply, value: { ...reply.value, items: Array.from({ length: 501 }, () => terminal) } },
      { ...reply, value: { ...reply.value, nextCursor: '' } },
      {
        ...reply,
        value: {
          ...reply.value,
          items: [{ ...terminal, scope: { ...terminal.scope, extra: true } }],
        },
      },
      {
        schemaVersion: 1,
        operation: 'dev.terminal.list',
        requestId: id,
        ok: false,
        error: { code: 'unavailable', retryable: true, message: 'Unavailable' },
      },
      {
        schemaVersion: 1,
        operation: 'dev.terminal.list',
        requestId: id,
        ok: false,
        error: { code: 'unavailable', retryable: true, message: 'Unavailable', extra: true },
      },
    ]
    for (const value of cases)
      expect(outcome(decodeTerminalListReply, value)).toEqual(outcome(decodeDevReply, value))
  })

  test('shares the canonical terminal record validator', () => {
    for (const value of [
      terminal,
      { ...terminal, id: 'invalid' },
      { ...terminal, lastSeq: '-1' },
      { ...terminal, extra: true },
    ]) {
      expect(outcome((item) => decodeTerminalRecordAt(item, 'terminalRecord'), value)).toEqual(
        outcome(decodeTerminalRecord, value)
      )
    }
  })
})

import { describe, expect, test } from 'bun:test'
import { decodeDevCommand, decodeDevReply, devOperationDefinitions } from '../src/dev-runtime'
import { PEER_DEV_OPERATIONS } from '../src/peer-dev'
import {
  decodeSteerRequest,
  decodeSteerSnapshot,
  STEER_COMMANDS_RETAINED,
} from '../src/dev-runtime-follow-ups'

const target = {
  harnessRunId: 'run-1',
  harnessInstallationId: 'inst-1',
  agentProfileId: 'profile-a',
  agentProfileVersion: 3,
  turnId: 'turn-1',
}
const send = {
  runtimeSessionId: 'session-1',
  expectedGeneration: 2,
  action: 'send',
  commandId: 'cmd-1',
  sequence: 1,
  mode: 'immediate',
  text: 'use rg',
  target,
} as const
const command = {
  commandId: 'cmd-1',
  sequence: 1,
  mode: 'immediate',
  harnessRunId: 'run-1',
  turnId: 'turn-1',
  text: 'use rg',
  bytes: 6,
  state: 'delivered',
} as const
const snapshot = {
  schemaVersion: 1,
  runtimeSessionId: 'session-1',
  generation: 2,
  capability: { mode: 'immediate', adapter: 'codex-app-server' },
  target,
  commands: [command],
}

describe('dev.session.steer contract (adea#451)', () => {
  test('is one session-bound operation under dev.session.manage, operate tier for peers', () => {
    const definition = devOperationDefinitions['dev.session.steer']
    expect(definition.capabilities).toEqual(['dev.session.manage'])
    expect(definition.resource).toEqual({ kind: 'runtime_session', idField: 'runtimeSessionId' })
    expect(PEER_DEV_OPERATIONS['dev.session.steer']).toBe('operate')
    const envelope = {
      schemaVersion: 1,
      operation: 'dev.session.steer',
      requestId: '00000000-0000-4000-8000-000000000004',
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: '2026-12-19T05:00:00.000Z',
      expiresAt: '2026-12-19T05:01:00.000Z',
      scope: {
        accountId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        runtimeNodeId: '00000000-0000-4000-8000-000000000003',
      },
      capabilities: definition.capabilities,
      resource: { kind: 'runtime_session', id: 'session-1', generation: 2 },
      idempotencyKey: 'steer-cmd-1',
      body: send,
    } as const
    expect(decodeDevCommand(envelope)).toEqual(envelope)
    expect(() =>
      decodeDevCommand({ ...envelope, resource: { ...envelope.resource, generation: 3 } })
    ).toThrow()
  })

  test('requests decode strictly and carry text only', () => {
    expect(decodeSteerRequest(send)).toEqual(send)
    expect(
      decodeSteerRequest({ runtimeSessionId: 's', expectedGeneration: 0, action: 'read' })
    ).toEqual({ runtimeSessionId: 's', expectedGeneration: 0, action: 'read' })
    for (const body of [
      { ...send, action: 'steerNow' },
      { ...send, text: '' },
      { ...send, text: '  \n ' },
      { ...send, text: 'x'.repeat(16_385) },
      { ...send, text: '\u0000' },
      { ...send, mode: 'later' },
      { ...send, sequence: -1 },
      { ...send, commandId: '' },
      { ...send, model: 'other' },
      { ...send, permissionMode: 'bypassPermissions' },
      { ...send, target: { ...target, approvalPolicy: 'never' } },
      { ...send, target: { ...target, turnId: undefined } },
      { runtimeSessionId: 's', expectedGeneration: 0, action: 'read', text: 'x' },
    ])
      expect(() => decodeSteerRequest(body)).toThrow()
  })

  test('snapshots decode strictly; only turn_ended offers the next turn', () => {
    expect(decodeSteerSnapshot(snapshot)).toEqual(snapshot as never)
    expect(Object.isFrozen(decodeSteerSnapshot(snapshot).commands[0])).toBe(true)
    const failed = { ...command, state: 'failed', failure: 'turn_ended', nextTurnOffered: true }
    expect(decodeSteerSnapshot({ ...snapshot, commands: [failed] }).commands[0]).toEqual(
      failed as never
    )
    for (const commands of [
      [{ ...command, bytes: 5 }],
      [{ ...command, state: 'failed' }],
      [{ ...command, failure: 'refused' }],
      [{ ...command, state: 'superseded' }],
      [{ ...command, state: 'failed', failure: 'refused', nextTurnOffered: true }],
      [command, command],
      Array.from({ length: STEER_COMMANDS_RETAINED + 1 }, (_, i) => ({
        ...command,
        commandId: `c${i}`,
      })),
    ])
      expect(() => decodeSteerSnapshot({ ...snapshot, commands })).toThrow()
    expect(() =>
      decodeSteerSnapshot({ ...snapshot, capability: { mode: 'unsupported' } })
    ).toThrow()
    expect(
      decodeSteerSnapshot({
        ...snapshot,
        capability: { mode: 'unsupported', reason: 'adapter_unsupported' },
      }).capability
    ).toEqual({ mode: 'unsupported', reason: 'adapter_unsupported' })
  })

  test('outcomes from before a restart decode strictly and never carry text (adea#456)', () => {
    const restored = {
      highestSequence: 4,
      outcomes: [
        { commandId: 'a', mode: 'next_turn', state: 'lost' },
        { commandId: 'b', state: 'unknown' },
        { commandId: 'c', mode: 'immediate', state: 'failed', failure: 'refused' },
        { commandId: 'd', mode: 'immediate', state: 'superseded', supersededBy: 'stopped' },
      ],
    }
    const decoded = decodeSteerSnapshot({ ...snapshot, restored })
    expect(decoded.restored).toEqual(restored as never)
    expect(Object.isFrozen(decoded.restored?.outcomes[0])).toBe(true)
    for (const outcomes of [
      [{ commandId: 'a', state: 'accepted' }],
      [{ commandId: 'a', state: 'delivered', text: 'use rg' }],
      [{ commandId: 'a', state: 'failed' }],
      [{ commandId: 'a', state: 'failed', failure: 'ambiguous' }],
      [{ commandId: 'a', state: 'lost', supersededBy: 'stopped' }],
      [{ commandId: 'cmd-1', state: 'delivered' }],
      [
        { commandId: 'a', state: 'lost' },
        { commandId: 'a', state: 'lost' },
      ],
      Array.from({ length: STEER_COMMANDS_RETAINED + 1 }, (_, i) => ({
        commandId: `r${i}`,
        state: 'unknown',
      })),
    ])
      expect(() =>
        decodeSteerSnapshot({ ...snapshot, restored: { ...restored, outcomes } })
      ).toThrow()
    expect(() => decodeSteerSnapshot({ ...snapshot, restored: { outcomes: [] } })).toThrow()
  })

  test('the reply decoder checks the snapshot', () => {
    const reply = {
      schemaVersion: 1,
      operation: 'dev.session.steer',
      requestId: '00000000-0000-4000-8000-000000000004',
      ok: true,
      observedAt: '2026-12-19T05:00:01.000Z',
      value: snapshot,
    }
    expect((decodeDevReply(reply) as { value: unknown }).value).toEqual(snapshot)
    expect(() => decodeDevReply({ ...reply, value: { ...snapshot, schemaVersion: 2 } })).toThrow()
  })
})

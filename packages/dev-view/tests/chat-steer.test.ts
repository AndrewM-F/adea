import { beforeEach, describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type {
  SteerCommand,
  SteerRestoredOutcome,
  SteerSnapshot,
} from '@adea-ai/types/dev-runtime-follow-ups'
import { summarizePhaseSamples } from '../../types/src/first-reply-latency'
import type { DevRuntimeService } from '../src/platform'
import {
  ChatRuntimeError,
  clearSteerAckSamples,
  createSteerController,
  createSteerPort,
  steerAckSamples,
  steerOfferText,
  steerStateText,
  type SteerIdentity,
  type SteerPort,
} from '../src/chat/model'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const IDENTITY: SteerIdentity = { runtimeSessionId: 'session-1', generation: 2 }
const TARGET = {
  harnessRunId: 'run-1',
  harnessInstallationId: 'inst-1',
  agentProfileId: 'profile-a',
  agentProfileVersion: 3,
  turnId: 'turn-1',
}

function snapshot(overrides: Partial<SteerSnapshot> = {}): SteerSnapshot {
  return {
    schemaVersion: 1,
    runtimeSessionId: IDENTITY.runtimeSessionId,
    generation: IDENTITY.generation,
    capability: { mode: 'immediate', adapter: 'codex-app-server' },
    target: TARGET,
    commands: [],
    ...overrides,
  }
}

const steerCommand = (patch: Partial<SteerCommand> = {}): SteerCommand => ({
  commandId: 'c1',
  sequence: 0,
  mode: 'immediate',
  harnessRunId: 'run-1',
  turnId: 'turn-1',
  text: 'use rg',
  bytes: 6,
  state: 'delivered',
  ...patch,
})

beforeEach(() => clearSteerAckSamples())

function service(reply: (command: DevCommand) => unknown) {
  const commands: DevCommand[] = []
  const fake = {
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      return { ok: true, value: reply(command) } as never
    },
  } as unknown as DevRuntimeService
  return { fake, commands }
}

describe('steer port', () => {
  test('reads without a key and sends under the command id, bound to the session generation', async () => {
    const { fake, commands } = service(() => snapshot())
    const port = createSteerPort(fake, SCOPE)
    await port.read(IDENTITY)
    await port.send(IDENTITY, {
      commandId: 'cmd-1',
      sequence: 0,
      mode: 'immediate',
      text: 'use rg',
      target: TARGET,
    })
    expect(commands.map((entry) => entry.operation)).toEqual([
      'dev.session.steer',
      'dev.session.steer',
    ])
    expect(commands[0]!.body).toEqual({
      runtimeSessionId: 'session-1',
      expectedGeneration: 2,
      action: 'read',
    })
    expect(commands[0]!.idempotencyKey).toBeUndefined()
    expect(commands[1]!.body).toEqual({
      runtimeSessionId: 'session-1',
      expectedGeneration: 2,
      action: 'send',
      commandId: 'cmd-1',
      sequence: 0,
      mode: 'immediate',
      text: 'use rg',
      target: TARGET,
    })
    expect(commands[1]!.idempotencyKey).toBe('steer-cmd-1')
    expect(commands[1]!.resource).toEqual({
      kind: 'runtime_session',
      id: 'session-1',
      generation: 2,
    })
  })

  test('an answer for another session or generation, or a malformed one, is refused', async () => {
    for (const reply of [snapshot({ generation: 3 }), snapshot({ runtimeSessionId: 'x' }), {}]) {
      const { fake } = service(() => reply)
      await expect(createSteerPort(fake, SCOPE).read(IDENTITY)).rejects.toThrow()
    }
  })
})

function scripted(reads: Array<SteerSnapshot | Error>, sends: Array<SteerSnapshot | Error>) {
  const calls: Array<{ method: string; input?: Record<string, unknown> }> = []
  const port: SteerPort = {
    read: async () => {
      calls.push({ method: 'read' })
      const next = reads.length > 1 ? reads.shift()! : reads[0]!
      if (next instanceof Error) throw next
      return next
    },
    send: async (_identity, input) => {
      calls.push({ method: 'send', input: { ...input } })
      const next = sends.shift()
      if (!next) throw new Error('unscripted send')
      if (next instanceof Error) throw next
      return next
    },
  }
  let id = 0
  let clock = 0
  const controller = createSteerController({
    port,
    identity: IDENTITY,
    randomId: () => `id-${++id}`,
    now: () => (clock += 7),
  })
  return { controller, calls }
}

describe('steer controller', () => {
  test('sends with the mode and target the host just showed', async () => {
    const delivered = snapshot({ commands: [steerCommand({ commandId: 'id-1' })] })
    const { controller, calls } = scripted([snapshot()], [delivered])
    expect(await controller.send('use rg')).toMatchObject({ kind: 'sent' })
    expect(calls.map((call) => call.method)).toEqual(['read', 'send'])
    expect(calls[1]!.input).toEqual({
      commandId: 'id-1',
      sequence: 0,
      mode: 'immediate',
      text: 'use rg',
      target: TARGET,
    })
  })

  test('an unsupported harness sends nothing and says why', async () => {
    const { controller, calls } = scripted(
      [
        snapshot({
          capability: { mode: 'unsupported', reason: 'adapter_unsupported' },
          target: undefined,
        }),
      ],
      []
    )
    expect(await controller.send('x')).toEqual({
      kind: 'not_sent',
      message: "This agent can't take a correction mid-turn. Queue it instead.",
    })
    expect(calls.map((call) => call.method)).toEqual(['read'])
  })

  test('a lost reply is resent with the same id and sequence; the host replays', async () => {
    const delivered = snapshot({ commands: [steerCommand({ commandId: 'id-1' })] })
    const { controller, calls } = scripted(
      [snapshot()],
      [new TypeError('network connection lost'), delivered]
    )
    expect(await controller.send('use rg')).toMatchObject({ kind: 'sent' })
    const sends = calls.filter((call) => call.method === 'send')
    expect(sends).toHaveLength(2)
    expect(sends[0]!.input).toEqual(sends[1]!.input)
  })

  test('a refusal the host means is not resent', async () => {
    const refusal = new ChatRuntimeError({
      code: 'capability_unavailable',
      retryable: false,
      message: 'steer is unavailable: turn_not_running',
    } as never)
    const { controller, calls } = scripted([snapshot()], [refusal])
    expect(await controller.send('x')).toEqual({
      kind: 'not_sent',
      message: 'steer is unavailable: turn_not_running',
    })
    expect(calls.filter((call) => call.method === 'send')).toHaveLength(1)
  })

  test('a turn that ended first is offered as the next turn, never sent there by itself', async () => {
    const offered = steerCommand({
      commandId: 'id-1',
      state: 'failed',
      failure: 'turn_ended',
      nextTurnOffered: true,
    })
    const { controller, calls } = scripted([snapshot()], [snapshot({ commands: [offered] })])
    expect(await controller.send('use rg')).toEqual({ kind: 'next_turn_offered', text: 'use rg' })
    expect(calls.filter((call) => call.method === 'send')).toHaveLength(1)
  })

  test('sequence continues past what the host already holds (another window, a reload)', async () => {
    const held = snapshot({ commands: [steerCommand({ commandId: 'old', sequence: 6 })] })
    const { controller, calls } = scripted(
      [held],
      [
        snapshot({
          commands: [
            steerCommand({ commandId: 'old', sequence: 6 }),
            steerCommand({ commandId: 'id-1', sequence: 7 }),
          ],
        }),
      ]
    )
    await controller.send('again')
    expect(calls[1]!.input!['sequence']).toBe(7)
  })

  test('submit-to-ack is recorded for the shared latency benchmark, without text', async () => {
    const { controller } = scripted(
      [snapshot()],
      [snapshot({ commands: [steerCommand({ commandId: 'id-1' })] })]
    )
    await controller.send('secret words')
    const samples = steerAckSamples()
    expect(samples).toEqual([{ phase: 'steer.submit_to_ack', startMs: 7, endMs: 14 }])
    expect(JSON.stringify(samples)).not.toContain('secret')
    expect(summarizePhaseSamples(samples)).toEqual({
      'steer.submit_to_ack': { samples: 1, p50: 7, p95: 7 },
    })
  })
})

const restored = (
  outcome: Omit<SteerRestoredOutcome, 'commandId'>,
  commandId = 'id-1'
): SteerSnapshot =>
  snapshot({ restored: { highestSequence: 4, outcomes: [{ commandId, ...outcome }] } })
const lostReply = () => new TypeError('network connection lost')

describe('a host restart, as the client sees it (adea#456)', () => {
  test('a lost reply answered after the restart is a known delivery', async () => {
    const { controller, calls } = scripted(
      [snapshot()],
      [lostReply(), restored({ state: 'delivered', mode: 'immediate' })]
    )
    expect(await controller.send('use rg')).toEqual({ kind: 'sent' })
    expect(controller.view().rows).toMatchObject([{ text: 'use rg', status: 'Steered' }])
    expect(calls.filter((call) => call.method === 'send')).toHaveLength(2)
  })

  test('a hand-off the restart cut short, or an earlier build’s id, is unknown, not unsent', async () => {
    for (const reply of [
      restored({ state: 'unknown', mode: 'immediate' }),
      restored({ state: 'unknown' }),
      // An older host replays with no outcome at all.
      snapshot(),
    ]) {
      const { controller } = scripted([snapshot()], [lostReply(), reply])
      expect(await controller.send('use rg')).toEqual({
        kind: 'unknown',
        message: 'May not have arrived',
      })
    }
  })

  test('a turn that ended first is still offered as the next one, with this window’s words', async () => {
    const { controller } = scripted(
      [snapshot()],
      [lostReply(), restored({ state: 'failed', failure: 'turn_ended', mode: 'immediate' })]
    )
    expect(await controller.send('use rg')).toEqual({ kind: 'next_turn_offered', text: 'use rg' })
    expect(controller.view().rows[0]).toMatchObject({ text: 'use rg', nextTurnOffered: true })
  })

  test('a held correction is read until the host is back, then shown lost and never resent', async () => {
    const held = steerCommand({ commandId: 'id-1', state: 'accepted', mode: 'next_turn' })
    const { controller, calls } = scripted(
      [snapshot(), lostReply(), restored({ state: 'lost', mode: 'next_turn' })],
      [snapshot({ commands: [held] })]
    )
    expect(await controller.send('use rg')).toEqual({ kind: 'sent' })
    await controller.refresh()
    expect(controller.waiting()).toBe(true)
    expect(controller.view().rows).toMatchObject([{ status: 'Runs after this turn' }])
    await controller.refresh()
    expect(controller.waiting()).toBe(false)
    expect(controller.view().rows).toEqual([
      {
        commandId: 'id-1',
        text: 'use rg',
        state: 'lost',
        status: 'Lost: the host restarted',
        nextTurnOffered: false,
      },
    ])
    expect(calls.filter((call) => call.method === 'send')).toHaveLength(1)
  })

  test('no answer at all is unknown, and is read again until the host says', async () => {
    const { controller, calls } = scripted(
      [snapshot(), restored({ state: 'delivered', mode: 'immediate' })],
      [lostReply(), lostReply(), lostReply()]
    )
    expect(await controller.send('use rg')).toMatchObject({ kind: 'unknown' })
    expect(controller.waiting()).toBe(true)
    expect(controller.view().rows).toMatchObject([{ status: 'May not have arrived' }])
    await controller.refresh()
    expect(controller.waiting()).toBe(false)
    expect(controller.view().rows).toMatchObject([{ text: 'use rg', status: 'Steered' }])
    expect(calls.filter((call) => call.method === 'send')).toHaveLength(3)
  })

  test('reading stops when the host says the generation is gone', async () => {
    const held = steerCommand({ state: 'accepted', mode: 'next_turn' })
    const gone = new ChatRuntimeError({
      code: 'stale_generation',
      retryable: false,
      message: 'the session moved to another generation',
    } as never)
    const { controller } = scripted([snapshot({ commands: [held] }), gone], [])
    await controller.refresh()
    expect(controller.waiting()).toBe(true)
    await controller.refresh()
    expect(controller.waiting()).toBe(false)
  })

  test('a new window shows only what needs the person, and sends past the old sequence', async () => {
    const seen = snapshot({
      restored: {
        highestSequence: 6,
        outcomes: [
          { commandId: 'legacy', state: 'unknown' },
          { commandId: 'done', state: 'delivered', mode: 'immediate' },
          { commandId: 'held', state: 'lost', mode: 'next_turn' },
        ],
      },
    })
    const { controller, calls } = scripted(
      [seen],
      [{ ...seen, commands: [steerCommand({ commandId: 'id-1', sequence: 7 })] }]
    )
    await controller.refresh()
    const rows = controller.view().rows
    expect(rows).toMatchObject([{ commandId: 'held', status: 'Lost: the host restarted' }])
    expect(rows[0]!.text).toBeUndefined()
    await controller.send('again')
    expect(calls.at(-1)!.input!['sequence']).toBe(7)
  })
})

describe('steer words', () => {
  test('the control says what will happen before sending', () => {
    expect(steerOfferText(snapshot())).toBe('Steer: act on this now')
    expect(
      steerOfferText(snapshot({ capability: { mode: 'next_turn', adapter: 'claude-stream-json' } }))
    ).toBe('Steer: runs right after this turn')
    expect(
      steerOfferText(snapshot({ capability: { mode: 'unsupported', reason: 'awaiting_approval' } }))
    ).toBe('Answer the permission request first.')
    expect(steerOfferText(undefined)).toBe('Steer is unavailable on this host.')
  })

  test('each transcript state reads differently', () => {
    const lines = [
      steerCommand({ state: 'accepted' }),
      steerCommand({ state: 'accepted', mode: 'next_turn' }),
      steerCommand({ state: 'delivered' }),
      steerCommand({ state: 'delivered', mode: 'next_turn' }),
      steerCommand({ state: 'superseded', supersededBy: 'newer_steer' }),
      steerCommand({ state: 'superseded', supersededBy: 'stopped' }),
      steerCommand({ state: 'superseded', supersededBy: 'run_ended' }),
      steerCommand({ state: 'failed', failure: 'turn_ended', nextTurnOffered: true }),
      steerCommand({ state: 'failed', failure: 'turn_mismatch' }),
      steerCommand({ state: 'failed', failure: 'target_changed' }),
      steerCommand({ state: 'failed', failure: 'ambiguous' }),
      steerCommand({ state: 'failed', failure: 'refused' }),
    ].map(steerStateText)
    expect(new Set(lines).size).toBe(lines.length)
    for (const line of lines) expect(line).not.toContain('—')
  })
})

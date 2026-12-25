// adea#451: steering a running coding agent through the host's session/turn authority. These pin
// every acceptance case on the coordinator with deterministic adapters; the Codex app-server
// adapter is exercised against a fake server in dev-runtime-steer-codex.test.ts.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun } from '../../../packages/types/src/dev-runtime'
import {
  decodeSteerSnapshot,
  type SteerTarget,
} from '../../../packages/types/src/dev-runtime-steer'
import {
  createSteerCoordinator,
  type SteerAdapter,
  type SteerAdapterLookup,
  type SteerDelivery,
} from '../shell/src/dev-runtime/harness/steer'
import { structuredTurnId } from '../shell/src/dev-runtime/harness/steer-register'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const scope = { accountId: 'acct', workspaceId: 'wsp', runtimeNodeId: 'node' }

function harnessRun(patch: Partial<HarnessRun> = {}): HarnessRun {
  return {
    id: 'run-1',
    scope,
    runtimeSessionId: 'session-1',
    installationId: 'inst-codex',
    agentProfile: { id: 'profile-a', version: 3, displayName: 'Coder', capabilityPolicyVersion: 1 },
    state: 'working',
    generation: 1,
    version: 4,
    startedAt: '2026-12-19T20:00:00.000Z',
    ...patch,
  }
}

type World = {
  generation: number
  archived: boolean
  active?: string
  runs: Map<string, HarnessRun>
  turn?: string
}

function setup(
  options: {
    adapter?: (world: World) => SteerAdapterLookup
    storageFile?: string
    timeoutMs?: number
  } = {}
) {
  const world: World = {
    generation: 2,
    archived: false,
    active: 'run-1',
    runs: new Map([['run-1', harnessRun()]]),
    turn: 'turn-1',
  }
  const calls: Array<{ turnId?: string; text: string; keys: string[] }> = []
  let respond: (input: { turnId?: string; text: string }) => Promise<SteerDelivery> = async () => ({
    ok: true,
  })
  const immediate: SteerAdapter = {
    id: 'codex-app-server',
    mode: 'immediate',
    activeTurn: () => world.turn,
    steer: async (input) => {
      calls.push({ turnId: input.turnId, text: input.text, keys: Object.keys(input).toSorted() })
      return respond(input)
    },
  }
  const coordinator = createSteerCoordinator({
    resolveSession: (id) =>
      id === 'session-1' || id === 'session-2'
        ? {
            generation: world.generation,
            archived: world.archived,
            ...(id === 'session-1' && world.active ? { activeHarnessRunId: world.active } : {}),
          }
        : undefined,
    run: (id) => world.runs.get(id),
    adapterFor: (run) => (options.adapter ? options.adapter(world) : run && immediate),
    ...(options.storageFile ? { storageFile: options.storageFile } : {}),
    deliveryTimeoutMs: options.timeoutMs ?? 200,
  })
  return {
    world,
    calls,
    coordinator,
    respond: (next: typeof respond) => {
      respond = next
    },
  }
}

const target = (patch: Partial<SteerTarget> = {}): SteerTarget => ({
  harnessRunId: 'run-1',
  harnessInstallationId: 'inst-codex',
  agentProfileId: 'profile-a',
  agentProfileVersion: 3,
  turnId: 'turn-1',
  ...patch,
})

const send = (patch: Record<string, unknown> = {}) => ({
  runtimeSessionId: 'session-1',
  expectedGeneration: 2,
  action: 'send',
  commandId: 'cmd-1',
  sequence: 1,
  mode: 'immediate',
  text: 'Use the existing helper instead',
  target: target(),
  ...patch,
})

const read = { runtimeSessionId: 'session-1', expectedGeneration: 2, action: 'read' }

describe('steer capability is shown before sending', () => {
  test('an immediate adapter reports the turn a send would be bound to', async () => {
    const { coordinator } = setup()
    const snapshot = await coordinator.execute(read)
    expect(snapshot.capability).toEqual({ mode: 'immediate', adapter: 'codex-app-server' })
    expect(snapshot.target).toEqual(target())
    expect(snapshot.commands).toEqual([])
  })

  test('a harness with no structured steer is unsupported, and a send is refused unrecorded', async () => {
    const { coordinator, calls } = setup({
      adapter: () => ({ unsupported: 'adapter_unsupported' }),
    })
    const snapshot = await coordinator.execute(read)
    expect(snapshot.capability).toEqual({ mode: 'unsupported', reason: 'adapter_unsupported' })
    expect(snapshot.target).toBeUndefined()
    await expect(coordinator.execute(send())).rejects.toMatchObject({
      code: 'capability_unavailable',
    })
    expect(calls).toEqual([])
    expect((await coordinator.execute(read)).commands).toEqual([])
  })

  test('between turns, waiting on an approval, archived or with no run there is nothing to steer', async () => {
    const { coordinator, world } = setup()
    world.turn = undefined
    world.runs.set('run-1', harnessRun({ state: 'awaiting_input' }))
    expect((await coordinator.execute(read)).capability).toMatchObject({
      mode: 'unsupported',
      reason: 'turn_not_running',
    })
    world.turn = 'turn-1'
    world.runs.set('run-1', harnessRun({ state: 'awaiting_approval' }))
    expect((await coordinator.execute(read)).capability).toMatchObject({
      reason: 'awaiting_approval',
    })
    world.archived = true
    expect((await coordinator.execute(read)).capability).toMatchObject({ reason: 'archived' })
    world.archived = false
    world.active = undefined
    expect((await coordinator.execute(read)).capability).toMatchObject({ reason: 'no_active_run' })
  })

  test('a stale generation is refused before anything else', async () => {
    const { coordinator } = setup()
    await expect(coordinator.execute({ ...read, expectedGeneration: 1 })).rejects.toMatchObject({
      code: 'stale_generation',
    })
    await expect(coordinator.execute(send({ expectedGeneration: 3 }))).rejects.toMatchObject({
      code: 'stale_generation',
    })
  })

  test('malformed or permission-bearing bodies fail closed in the strict decoder', async () => {
    const { coordinator, calls } = setup()
    for (const body of [
      send({ text: '   ' }),
      send({ mode: 'now' }),
      send({ permissionMode: 'bypassPermissions' }),
      send({ target: { ...target(), sandbox: 'danger-full-access' } }),
      send({ agentProfileId: 'profile-b' }),
      send({ commandId: ' padded ' }),
    ])
      await expect(coordinator.execute(body)).rejects.toThrow()
    expect(calls).toEqual([])
  })
})

describe('immediate steer (fast correction inside the running turn)', () => {
  test('is delivered to the named turn once, with the text only', async () => {
    const { coordinator, calls } = setup()
    const snapshot = await coordinator.execute(send())
    expect(snapshot.commands).toEqual([
      {
        commandId: 'cmd-1',
        sequence: 1,
        mode: 'immediate',
        harnessRunId: 'run-1',
        turnId: 'turn-1',
        text: 'Use the existing helper instead',
        bytes: 31,
        state: 'delivered',
      },
    ])
    // Nothing but the run, the turn, the text and the abort signal reaches the adapter: no
    // profile, model, mode or permission can be switched by a steer.
    expect(calls).toEqual([
      {
        turnId: 'turn-1',
        text: 'Use the existing helper instead',
        keys: ['run', 'signal', 'text', 'turnId'],
      },
    ])
  })

  test('the channel is re-admitted before any effect, and a refusal sends nothing', async () => {
    const { coordinator, calls } = setup()
    await expect(
      coordinator.execute(send(), {
        authorize: async () => {
          throw { code: 'token_expired', retryable: false, message: 'expired' }
        },
      })
    ).rejects.toMatchObject({ code: 'token_expired' })
    expect(calls).toEqual([])
    let fenced = 0
    await coordinator.execute(send(), { authorize: async () => () => (fenced += 1) })
    expect(fenced).toBe(1)
    expect(calls).toHaveLength(1)
  })

  test('disconnect between delivery and ack: the retry replays, it never delivers twice', async () => {
    const { coordinator, calls } = setup()
    // The first reply is lost on the way back (the client never sees it).
    void (await coordinator.execute(send()))
    const retried = await coordinator.execute(send())
    expect(retried.commands.map((command) => command.state)).toEqual(['delivered'])
    expect(calls).toHaveLength(1)
  })

  test('duplicate commands sent at once deliver once', async () => {
    const { coordinator, calls, respond } = setup()
    respond(async () => {
      await Bun.sleep(20)
      return { ok: true }
    })
    const [first, second] = await Promise.all([
      coordinator.execute(send()),
      coordinator.execute(send()),
    ])
    expect(first.commands).toEqual(second.commands)
    expect(calls).toHaveLength(1)
  })

  test('the same command id for another correction is an idempotency conflict', async () => {
    const { coordinator } = setup()
    await coordinator.execute(send())
    await expect(coordinator.execute(send({ text: 'something else' }))).rejects.toMatchObject({
      code: 'idempotency_conflict',
    })
  })

  test('out of order: an older correction arriving after a newer one is superseded, not sent', async () => {
    const { coordinator, calls } = setup()
    await coordinator.execute(send({ commandId: 'cmd-2', sequence: 2, text: 'second' }))
    const late = await coordinator.execute(send({ commandId: 'cmd-1', sequence: 1, text: 'first' }))
    expect(late.commands.map((command) => [command.commandId, command.state])).toEqual([
      ['cmd-2', 'delivered'],
      ['cmd-1', 'superseded'],
    ])
    expect(late.commands[1]!.supersededBy).toBe('newer_steer')
    expect(calls.map((call) => call.text)).toEqual(['second'])
  })

  test('commands for one session are taken one at a time, in arrival order', async () => {
    const { coordinator, calls, respond } = setup()
    const order: string[] = []
    respond(async ({ text }) => {
      order.push(`start ${text}`)
      await Bun.sleep(text === 'a' ? 30 : 1)
      order.push(`end ${text}`)
      return { ok: true }
    })
    await Promise.all([
      coordinator.execute(send({ commandId: 'a', sequence: 1, text: 'a' })),
      coordinator.execute(send({ commandId: 'b', sequence: 2, text: 'b' })),
    ])
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b'])
    expect(calls).toHaveLength(2)
  })

  test('the turn completes concurrently: failed turn_ended, with the next turn offered', async () => {
    const { coordinator, respond } = setup()
    respond(async () => ({ ok: false, failure: 'turn_ended' }))
    const snapshot = await coordinator.execute(send())
    expect(snapshot.commands[0]).toMatchObject({
      state: 'failed',
      failure: 'turn_ended',
      nextTurnOffered: true,
    })
  })

  test('the turn already ended before the send: offered as the next turn, never re-targeted', async () => {
    const { coordinator, world, calls } = setup()
    world.turn = 'turn-2' // a later turn of the same run is running now
    const moved = await coordinator.execute(send())
    expect(moved.commands[0]).toMatchObject({ state: 'failed', failure: 'turn_ended' })
    expect(moved.commands[0]!.nextTurnOffered).toBe(true)
    world.turn = undefined
    world.runs.set('run-1', harnessRun({ state: 'awaiting_input' }))
    const idle = await coordinator.execute(send({ commandId: 'cmd-2', sequence: 2 }))
    expect(idle.commands[1]).toMatchObject({ state: 'failed', failure: 'turn_ended' })
    expect(calls).toEqual([])
  })

  test('a hand-off that times out is ambiguous and never retried', async () => {
    const { coordinator, calls, respond } = setup({ timeoutMs: 20 })
    respond(() => new Promise(() => undefined))
    const snapshot = await coordinator.execute(send())
    expect(snapshot.commands[0]).toMatchObject({ state: 'failed', failure: 'ambiguous' })
    expect(snapshot.commands[0]!.nextTurnOffered).toBeUndefined()
    await coordinator.execute(send())
    expect(calls).toHaveLength(1)
  })
})

describe('the immutable target', () => {
  test('another profile or account on the same run is target_changed, never steered', async () => {
    const { coordinator, calls } = setup()
    for (const [index, patch] of [
      { agentProfileId: 'profile-b' },
      { agentProfileVersion: 4 },
      { harnessInstallationId: 'inst-other' },
      { providerProfileId: '00000000-0000-4000-8000-000000000001' },
    ].entries()) {
      const snapshot = await coordinator.execute(
        send({ commandId: `cmd-${index}`, sequence: index + 1, target: target(patch) })
      )
      expect(snapshot.commands.at(-1)).toMatchObject({ state: 'failed', failure: 'target_changed' })
      expect(snapshot.commands.at(-1)!.nextTurnOffered).toBeUndefined()
    }
    expect(calls).toEqual([])
  })

  test('a run of another session is refused outright', async () => {
    const { coordinator, world, calls } = setup()
    world.runs.set('run-9', harnessRun({ id: 'run-9', runtimeSessionId: 'session-2' }))
    await expect(
      coordinator.execute(send({ target: target({ harnessRunId: 'run-9' }) }))
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
    expect(calls).toEqual([])
  })

  test('a replaced run took its turn with it: the next turn is offered instead', async () => {
    const { coordinator, world, calls } = setup()
    world.runs.set('run-2', harnessRun({ id: 'run-2' }))
    world.active = 'run-2'
    const snapshot = await coordinator.execute(send())
    expect(snapshot.commands[0]).toMatchObject({
      state: 'failed',
      failure: 'turn_ended',
      nextTurnOffered: true,
    })
    expect(calls).toEqual([])
  })
})

describe('queued next-turn steer (structured lane)', () => {
  function queued() {
    const delivered: Array<{ commandId: string; text: string; version: number }> = []
    let result: SteerDelivery = { ok: true }
    const env = setup({
      adapter: (world) => ({
        id: 'claude-stream-json',
        mode: 'next_turn',
        activeTurn: () => world.turn,
        deliverNextTurn: async ({ run, commandId, text }) => {
          delivered.push({ commandId, text, version: run.version })
          return result
        },
      }),
    })
    const boundary = (version: number) => {
      const run = harnessRun({ state: 'awaiting_input', version })
      env.world.runs.set('run-1', run)
      env.world.turn = undefined
      env.coordinator.observeRun(run)
    }
    const working = (version: number, turn: string) => {
      const run = harnessRun({ state: 'working', version })
      env.world.runs.set('run-1', run)
      env.world.turn = turn
      env.coordinator.observeRun(run)
    }
    return {
      ...env,
      delivered,
      boundary,
      working,
      fail: (next: SteerDelivery) => (result = next),
    }
  }

  test('is accepted now and handed to the same run at the end of the turn, once', async () => {
    const { coordinator, delivered, boundary } = queued()
    const accepted = await coordinator.execute(send({ mode: 'next_turn' }))
    expect(accepted.capability).toEqual({ mode: 'next_turn', adapter: 'claude-stream-json' })
    expect(accepted.commands[0]!.state).toBe('accepted')
    expect(delivered).toEqual([])
    boundary(5)
    boundary(5) // the same boundary observed again is not a second one
    await coordinator.idle()
    expect(delivered).toEqual([
      { commandId: 'cmd-1', text: 'Use the existing helper instead', version: 5 },
    ])
    expect((await coordinator.execute(read)).commands[0]!.state).toBe('delivered')
  })

  test('two held corrections take one boundary each, in order', async () => {
    const { coordinator, delivered, boundary, working } = queued()
    await coordinator.execute(send({ mode: 'next_turn', commandId: 'a', sequence: 1, text: 'a' }))
    await coordinator.execute(send({ mode: 'next_turn', commandId: 'b', sequence: 2, text: 'b' }))
    boundary(5)
    await coordinator.idle()
    working(6, 'turn-2')
    boundary(7)
    await coordinator.idle()
    expect(delivered.map((entry) => [entry.text, entry.version])).toEqual([
      ['a', 5],
      ['b', 7],
    ])
  })

  test('Stop supersedes what was held; nothing is delivered afterwards', async () => {
    const { coordinator, world, delivered } = queued()
    await coordinator.execute(send({ mode: 'next_turn' }))
    const cancelled = harnessRun({ state: 'cancelled', version: 5 })
    world.runs.set('run-1', cancelled)
    coordinator.observeRun(cancelled)
    await coordinator.idle()
    const snapshot = await coordinator.execute(read)
    expect(snapshot.commands[0]).toMatchObject({ state: 'superseded', supersededBy: 'stopped' })
    expect(delivered).toEqual([])
  })

  test('a run that ends otherwise supersedes as run_ended', async () => {
    const { coordinator, world } = queued()
    await coordinator.execute(send({ mode: 'next_turn' }))
    const failed = harnessRun({ state: 'failed', version: 5 })
    world.runs.set('run-1', failed)
    coordinator.observeRun(failed)
    expect((await coordinator.execute(read)).commands[0]).toMatchObject({
      supersededBy: 'run_ended',
    })
  })

  test('a new generation (Stop then relaunch) retires the old generation’s held steers', async () => {
    const { coordinator, world, delivered, boundary } = queued()
    await coordinator.execute(send({ mode: 'next_turn' }))
    world.generation = 3
    await coordinator.execute(send({ mode: 'next_turn', expectedGeneration: 3, commandId: 'x' }))
    world.generation = 2
    const old = await coordinator.execute(read)
    expect(old.commands[0]).toMatchObject({ state: 'superseded', supersededBy: 'stopped' })
    world.generation = 3
    boundary(9)
    await coordinator.idle()
    expect(delivered.map((entry) => entry.commandId)).toEqual(['x'])
  })

  test('a boundary of another run, or after the run moved on, delivers nothing', async () => {
    const { coordinator, world, delivered } = queued()
    await coordinator.execute(send({ mode: 'next_turn' }))
    const other = harnessRun({ id: 'run-2', state: 'awaiting_input', version: 5 })
    world.runs.set('run-2', other)
    coordinator.observeRun(other)
    // Observed at version 5, but the run is already working again when the delivery runs.
    const stale = harnessRun({ state: 'awaiting_input', version: 5 })
    world.runs.set('run-1', harnessRun({ state: 'working', version: 6 }))
    coordinator.observeRun(stale)
    await coordinator.idle()
    expect(delivered).toEqual([])
    expect((await coordinator.execute(read)).commands[0]!.state).toBe('accepted')
  })

  test('a refused hand-off fails without a retry', async () => {
    const { coordinator, delivered, boundary, fail } = queued()
    fail({ ok: false, failure: 'refused' })
    await coordinator.execute(send({ mode: 'next_turn' }))
    boundary(5)
    await coordinator.idle()
    boundary(6)
    await coordinator.idle()
    expect(delivered).toHaveLength(1)
    expect((await coordinator.execute(read)).commands[0]).toMatchObject({
      state: 'failed',
      failure: 'refused',
    })
  })

  test('the mode the host showed must be the mode sent', async () => {
    const { coordinator } = queued()
    await expect(coordinator.execute(send({ mode: 'immediate' }))).rejects.toMatchObject({
      code: 'invalid_state',
    })
  })
})

describe('outcomes survive a host restart without the text', () => {
  test('a retry after restart replays instead of sending again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-steer-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const storageFile = join(dir, 'steer.json')
    const first = setup({ storageFile })
    await first.coordinator.execute(send())
    expect(first.calls).toHaveLength(1)
    const raw = await Bun.file(storageFile).text()
    expect(raw).not.toContain('existing helper')

    const second = setup({ storageFile })
    const replay = decodeSteerSnapshot(await second.coordinator.execute(send()))
    expect(second.calls).toEqual([])
    expect(replay.commands).toEqual([])
    // The first reply may never have arrived: the known delivery is told under the same id.
    expect(replay.restored).toEqual({
      highestSequence: 1,
      outcomes: [{ commandId: 'cmd-1', mode: 'immediate', state: 'delivered' }],
    })
    // A client that only reads again is told the same.
    expect((await second.coordinator.execute(read)).restored).toEqual(replay.restored)
    await expect(second.coordinator.execute(send({ text: 'other' }))).rejects.toMatchObject({
      code: 'idempotency_conflict',
    })
    // Sequence ordering survives too: an older command is superseded, not sent.
    const late = await second.coordinator.execute(send({ commandId: 'cmd-0', sequence: 0 }))
    expect(late.commands[0]!.state).toBe('superseded')
    expect(second.calls).toEqual([])
  })
})

describe('what a host restart leaves of a correction (adea#456)', () => {
  function file() {
    const dir = mkdtempSync(join(tmpdir(), 'adea-steer-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    return join(dir, 'steer.json')
  }

  /** A host with a next-turn lane; `deliver` is what a hand-off does. */
  function lane(storageFile: string, deliver: () => Promise<SteerDelivery>) {
    const delivered: string[] = []
    const env = setup({
      storageFile,
      adapter: (world) => ({
        id: 'claude-stream-json',
        mode: 'next_turn',
        activeTurn: () => world.turn,
        deliverNextTurn: async ({ commandId }) => {
          delivered.push(commandId)
          return deliver()
        },
      }),
    })
    const boundary = (version: number) => {
      const run = harnessRun({ state: 'awaiting_input', version })
      env.world.runs.set('run-1', run)
      env.world.turn = undefined
      env.coordinator.observeRun(run)
    }
    return { ...env, delivered, boundary }
  }

  test('accepted for the next turn, not handed over yet: lost, and never delivered', async () => {
    const storageFile = file()
    const first = lane(storageFile, async () => ({ ok: true }))
    await first.coordinator.execute(send({ mode: 'next_turn' }))

    const second = lane(storageFile, async () => ({ ok: true }))
    second.boundary(5)
    await second.coordinator.idle()
    const lost = [{ commandId: 'cmd-1', mode: 'next_turn', state: 'lost' }]
    const seen = await second.coordinator.execute(read)
    expect(decodeSteerSnapshot(seen).restored?.outcomes).toEqual(lost as never)
    const replay = await second.coordinator.execute(send({ mode: 'next_turn' }))
    expect(replay.restored?.outcomes).toEqual(lost as never)
    second.boundary(6)
    await second.coordinator.idle()
    expect(second.delivered).toEqual([])
    // Still lost once this host has written its own records and restarted again.
    await second.coordinator.execute(send({ mode: 'next_turn', commandId: 'cmd-0', sequence: 0 }))
    const third = lane(storageFile, async () => ({ ok: true }))
    expect((await third.coordinator.execute(read)).restored?.outcomes[0]).toEqual(lost[0] as never)
  })

  test('during an immediate hand-off: unknown, and not sent again', async () => {
    const storageFile = file()
    const first = setup({ storageFile, timeoutMs: 60_000 })
    let release: (delivery: SteerDelivery) => void = () => undefined
    first.respond(() => new Promise((resolve) => (release = resolve)))
    const flight = first.coordinator.execute(send())
    while (first.calls.length === 0) await Bun.sleep(1)

    const second = setup({ storageFile })
    const replay = decodeSteerSnapshot(await second.coordinator.execute(send()))
    expect(replay.restored?.outcomes).toEqual([
      { commandId: 'cmd-1', mode: 'immediate', state: 'unknown' },
    ])
    expect(second.calls).toEqual([])
    release({ ok: true })
    await flight
  })

  test('during a next-turn hand-off: unknown, never lost', async () => {
    const storageFile = file()
    let release: (delivery: SteerDelivery) => void = () => undefined
    const first = lane(storageFile, () => new Promise((resolve) => (release = resolve)))
    await first.coordinator.execute(send({ mode: 'next_turn' }))
    first.boundary(5)
    while (first.delivered.length === 0) await Bun.sleep(1)

    const second = lane(storageFile, async () => ({ ok: true }))
    second.boundary(5)
    await second.coordinator.idle()
    expect((await second.coordinator.execute(read)).restored?.outcomes).toEqual([
      { commandId: 'cmd-1', mode: 'next_turn', state: 'unknown' },
    ])
    expect(second.delivered).toEqual([])
    release({ ok: true })
    await first.coordinator.idle()
  })

  test('a timed-out hand-off stays unknown; a refusal keeps its reason', async () => {
    const storageFile = file()
    const first = setup({ storageFile, timeoutMs: 20 })
    first.respond(() => new Promise(() => undefined))
    await first.coordinator.execute(send())
    first.respond(async () => ({ ok: false, failure: 'turn_mismatch' }))
    await first.coordinator.execute(send({ commandId: 'cmd-2', sequence: 2 }))
    await first.coordinator.execute(send({ commandId: 'cmd-0', sequence: 0 }))
    const second = setup({ storageFile })
    expect((await second.coordinator.execute(read)).restored?.outcomes).toEqual([
      { commandId: 'cmd-1', mode: 'immediate', state: 'unknown' },
      { commandId: 'cmd-2', mode: 'immediate', state: 'failed', failure: 'turn_mismatch' },
      { commandId: 'cmd-0', mode: 'immediate', state: 'superseded', supersededBy: 'newer_steer' },
    ])
  })

  test('an id and digest kept by an earlier build, or an unreadable outcome, is unknown', async () => {
    const storageFile = file()
    await setup({ storageFile }).coordinator.execute(send())
    const stored = await Bun.file(storageFile).json()
    for (const outcome of [
      undefined,
      { commandId: 'cmd-1', state: 'sent' },
      { commandId: 'another', state: 'delivered' },
    ]) {
      stored.records[0].seen[0].outcome = outcome
      await Bun.write(storageFile, JSON.stringify(stored))
      const { coordinator, calls } = setup({ storageFile })
      const replay = decodeSteerSnapshot(await coordinator.execute(send()))
      expect(replay.restored?.outcomes).toEqual([{ commandId: 'cmd-1', state: 'unknown' }])
      expect(calls).toEqual([])
    }
  })

  test('a hand-off that cannot be recorded first is not made', async () => {
    const storageFile = file()
    const { coordinator, delivered, boundary } = lane(storageFile, async () => ({ ok: true }))
    await coordinator.execute(send({ mode: 'next_turn' }))
    rmSync(storageFile)
    mkdirSync(storageFile)
    boundary(5)
    await coordinator.idle()
    expect(delivered).toEqual([])
    expect((await coordinator.execute(read)).commands[0]).toMatchObject({
      state: 'failed',
      failure: 'refused',
    })
  })

  test('outcomes are bounded, hold no text, and a resent older id is still answered', async () => {
    const storageFile = file()
    const first = setup({ storageFile })
    for (let sequence = 0; sequence < 40; sequence += 1)
      await first.coordinator.execute(
        send({ commandId: `c${sequence}`, sequence, text: `secret ${sequence}` })
      )
    // A trimmed command is told only when it is resent; nothing here predates a restart.
    expect((await first.coordinator.execute(read)).restored).toBeUndefined()
    const trimmed = await first.coordinator.execute(
      send({ commandId: 'c0', sequence: 0, text: 'secret 0' })
    )
    expect(trimmed.restored?.outcomes).toMatchObject([{ commandId: 'c0', state: 'delivered' }])
    expect(await Bun.file(storageFile).text()).not.toContain('secret')

    const second = setup({ storageFile })
    const seen = decodeSteerSnapshot(await second.coordinator.execute(read))
    expect(seen.restored?.outcomes).toHaveLength(32)
    expect(seen.restored?.highestSequence).toBe(39)
    const replay = decodeSteerSnapshot(
      await second.coordinator.execute(send({ commandId: 'c0', sequence: 0, text: 'secret 0' }))
    )
    expect(replay.restored?.outcomes).toHaveLength(32)
    expect(replay.restored?.outcomes.at(-1)).toMatchObject({ commandId: 'c0', state: 'delivered' })
    expect(second.calls).toEqual([])
  })
})

describe('structured turn identity', () => {
  test('a turn is named by its start, and an approval inside it does not start another', () => {
    const run = harnessRun({ state: 'working', installationId: 'inst-claude' })
    const turn = structuredTurnId(run, [
      { from: 'starting', to: 'awaiting_input', observedAt: 't0' },
      { from: 'awaiting_input', to: 'working', observedAt: 't1' },
      { from: 'working', to: 'awaiting_approval', observedAt: 't2' },
      { from: 'awaiting_approval', to: 'working', observedAt: 't3' },
    ])
    expect(turn).toBe('run-1@t1')
    expect(
      structuredTurnId(run, [
        { from: 'awaiting_input', to: 'working', observedAt: 't1' },
        { from: 'working', to: 'awaiting_input', observedAt: 't4' },
        { from: 'awaiting_input', to: 'working', observedAt: 't5' },
      ])
    ).toBe('run-1@t5')
    expect(structuredTurnId(harnessRun({ state: 'awaiting_input' }), [])).toBeUndefined()
  })
})

describe('registerSteer: the authorized operation and its two adapters', async () => {
  const { registerSteer } = await import('../shell/src/dev-runtime/harness/steer-register')

  function host(options: { terminal?: boolean; codex?: boolean } = {}) {
    let provider: ((command: any, identity?: any) => unknown) | undefined
    const prompts: Array<Record<string, unknown>> = []
    const recorded: Array<{ commandId: string; text: string; bytes: number }> = []
    let current = harnessRun({
      installationId: 'inst-claude',
      ...(options.terminal ? { terminalId: 'term-1', terminalGeneration: 1 } : {}),
    })
    const session = {
      id: 'session-1',
      scope,
      generation: 2,
      archived: false,
      activeHarnessRunId: 'run-1',
    } as never
    const coordinator = registerSteer({
      authority: {
        registerCommandProvider: (operation, handler) => {
          expect(operation).toBe('dev.session.steer')
          provider = handler
        },
        reauthorizeCommand: async () => () => undefined,
      },
      scope,
      resolveSession: (id) => (id === 'session-1' ? session : undefined),
      runs: {
        get: (id) => (id === current.id ? current : undefined),
        transitions: () => [
          { from: 'awaiting_input', to: 'working', observedAt: 't1', source: 'host' },
        ],
      },
      lane: {
        readyFor: () =>
          ({ id: 'conn-1', generation: 7, harnessInstallationId: 'inst-claude' }) as never,
        deliverPrompt: async (request) => {
          prompts.push(request as never)
          return { ok: true, bytes: new TextEncoder().encode(request.prompt).byteLength } as never
        },
      },
      structuredDelivery: true,
      codexFollower: () =>
        options.codex
          ? ({
              activeTurnId: () => 'turn-x',
              steer: async () => ({ ok: true }),
              stop: async () => undefined,
            } as never)
          : undefined,
      family: () => 'claude-code',
      recordDelivered: (delivered) => recorded.push(delivered),
    })
    const command = (body: Record<string, unknown>, commandScope = scope) => ({
      scope: commandScope,
      body,
    })
    return {
      coordinator,
      prompts,
      recorded,
      call: (body: Record<string, unknown>, commandScope = scope) =>
        Promise.resolve().then(() => provider!(command(body, commandScope))),
      setRun: (patch: Partial<HarnessRun>) => {
        current = { ...current, ...patch }
        coordinator.observeRun(current)
      },
    }
  }

  test('Claude Code stream-json: queued for the next turn, delivered over the same lane', async () => {
    const h = host()
    const shown = (await h.call(read)) as any
    expect(shown.capability).toEqual({ mode: 'next_turn', adapter: 'claude-stream-json' })
    expect(shown.target.turnId).toBe('run-1@t1')
    await h.call(
      send({
        mode: 'next_turn',
        target: { ...target(), harnessInstallationId: 'inst-claude', turnId: 'run-1@t1' },
      })
    )
    expect(h.prompts).toEqual([])
    h.setRun({ state: 'awaiting_input', version: 5 })
    await h.coordinator.idle()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toMatchObject({
      acpConnectionId: 'conn-1',
      expectedGeneration: 7,
      runtimeSessionId: 'session-1',
      harnessRunId: 'run-1',
      prompt: 'Use the existing helper instead',
    })
    expect(Object.keys(h.prompts[0]!).toSorted()).toEqual([
      'acpConnectionId',
      'expectedGeneration',
      'harnessRunId',
      'prompt',
      'runtimeSessionId',
      'signal',
    ])
    expect(h.recorded).toEqual([
      expect.objectContaining({ commandId: 'cmd-1', text: 'Use the existing helper instead' }),
    ])
  })

  test('a TUI with no structured server is unsupported: no keystroke fallback', async () => {
    const h = host({ terminal: true })
    expect(((await h.call(read)) as any).capability).toEqual({
      mode: 'unsupported',
      reason: 'adapter_unsupported',
    })
  })

  test('Codex in its TUI is immediate through its app-server', async () => {
    const h = host({ terminal: true, codex: true })
    const shown = (await h.call(read)) as any
    expect(shown.capability).toEqual({ mode: 'immediate', adapter: 'codex-app-server' })
    expect(shown.target.turnId).toBe('turn-x')
  })

  test('another scope is refused before the body is read', async () => {
    const h = host()
    await expect(h.call(read, { ...scope, workspaceId: 'other' })).rejects.toMatchObject({
      code: 'channel_unauthorized',
    })
  })
})

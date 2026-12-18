import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun, HarnessRunState } from '../../../packages/types/src/dev-runtime'
import {
  createLimitRecoveryHost,
  readResumeAfterLimitReset,
  SYSTEM_PROFILE,
} from '../shell/src/dev-runtime/harness/limit-recovery-host'
import { LIMIT_RECOVERY_PROMPT } from '../shell/src/dev-runtime/harness/limit-recovery'
import { providerFailure } from '../shell/src/dev-runtime/harness/provider-failure'

const FAILED_AT = Date.parse('2026-12-18T10:00:00.000Z')
const RESET_AT = '2026-12-18T15:00:00.000Z'
const RESET_MS = Date.parse(RESET_AT)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type ProfileState = 'signed_in' | 'signed_out' | 'expired' | 'revoked'

function harness(options: { profileId?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-limit-recovery-'))
  dirs.push(dataDir)
  const world = {
    now: FAILED_AT,
    state: 'awaiting_input' as HarnessRunState,
    active: 'run-1' as string | undefined,
    autoResume: true,
    profile: 'signed_in' as ProfileState,
    online: true,
    pending: false,
    sendResult: 'sent' as 'sent' | 'refused',
    sent: [] as { runtimeSessionId: string; runId: string; key: string; prompt: string }[],
    profileAsked: [] as (string | undefined)[],
  }
  const run = (): HarnessRun =>
    ({
      id: 'run-1',
      scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
      runtimeSessionId: 'session-1',
      installationId: 'claude',
      agentProfile: { id: 'default', version: 1 },
      ...(options.profileId ? { providerProfileId: options.profileId } : {}),
      state: world.state,
      generation: 3,
      version: 7,
    }) as HarnessRun
  const host = createLimitRecoveryHost({
    dataDir,
    now: () => world.now,
    run: (id) => (id === 'run-1' ? run() : undefined),
    activeRunId: () => world.active,
    autoResume: () => world.autoResume,
    profileState: async (current) => {
      world.profileAsked.push(current.providerProfileId)
      return world.profile
    },
    online: async () => world.online,
    pendingRequest: () => world.pending,
    send: async (request) => {
      world.sent.push(request)
      return world.sendResult
    },
    timer: false,
  })
  const limitTurn = (resetAt = RESET_AT) => ({
    sessionUpdate: 'prompt_response',
    stopReason: 'error',
    failure: providerFailure({ class: 'usage_limit', resetAt, scope: 'account' }),
  })
  return { host, world, run, dataDir, limitTurn }
}

describe('resuming a run once after its usage limit resets (adea#403)', () => {
  test('a limit failure is armed, waits for the reset, then sends one continue message', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), limitTurn())
    await host.tick()
    const [record] = host.records()
    expect(record?.profileId).toBe(SYSTEM_PROFILE)
    expect(record?.armedKey).toBe(`limit-arm:run-1:3:${RESET_MS}`)
    expect(world.sent).toEqual([])

    world.now = RESET_MS + 1_000
    await host.tick()
    expect(world.sent).toEqual([
      {
        runtimeSessionId: 'session-1',
        runId: 'run-1',
        key: `limit-resume:run-1:3:${RESET_MS}`,
        prompt: LIMIT_RECOVERY_PROMPT,
      },
    ])
    // Ticks after the resume, and the run failing on the same limit again, never send a second.
    await host.tick()
    host.observeTurnEnd(run(), limitTurn('2026-12-18T20:00:00.000Z'))
    world.now = Date.parse('2026-12-18T20:00:01.000Z')
    await host.tick()
    expect(world.sent).toHaveLength(1)
  })

  test('the resume key is stored before the send, so a send that never returns is not repeated', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), limitTurn())
    await host.tick()
    world.now = RESET_MS + 1
    world.sendResult = 'refused'
    await host.tick()
    await host.tick()
    expect(world.sent).toHaveLength(1)
    expect(host.records()[0]?.resumedKey).toBe(`limit-resume:run-1:3:${RESET_MS}`)
  })

  test('nothing continues unless the person turned the setting on; turning it off holds a waiting run', async () => {
    const { host, world, run, limitTurn } = harness()
    world.autoResume = false
    host.observeTurnEnd(run(), limitTurn())
    world.now = RESET_MS + 1
    await host.tick()
    expect(world.sent).toEqual([])
    // Kept, not dropped: turning it on before the reset is a day old still continues the run.
    expect(host.records()).toHaveLength(1)
    world.autoResume = true
    await host.tick()
    expect(world.sent).toHaveLength(1)
  })

  test('a signed-out account (reauth) holds the resume until it signs in again', async () => {
    const { host, world, run, limitTurn } = harness({ profileId: 'work' })
    host.observeTurnEnd(run(), limitTurn())
    world.now = RESET_MS + 1
    world.profile = 'signed_out'
    await host.tick()
    expect(world.sent).toEqual([])
    expect(world.profileAsked.at(-1)).toBe('work')
    world.profile = 'signed_in'
    await host.tick()
    expect(world.sent).toHaveLength(1)
    // The run kept its launch account: no other account was asked about or used.
    expect(new Set(world.profileAsked)).toEqual(new Set(['work']))
    expect(host.records()[0]?.profileId).toBe('work')
  })

  test('an expired token or a removed (revoked) account never sends', async () => {
    for (const state of ['expired', 'revoked'] as const) {
      const { host, world, run, limitTurn } = harness({ profileId: 'work' })
      host.observeTurnEnd(run(), limitTurn())
      world.now = RESET_MS + 1
      world.profile = state
      await host.tick()
      await host.tick()
      expect(world.sent).toEqual([])
      // A day after the reset the person has moved on: the record goes.
      world.now = RESET_MS + 25 * 60 * 60 * 1_000
      await host.tick()
      expect(host.records()).toEqual([])
    }
  })

  test('offline holds the resume; back online it continues', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), limitTurn())
    world.now = RESET_MS + 1
    world.online = false
    await host.tick()
    expect(world.sent).toEqual([])
    world.online = true
    await host.tick()
    expect(world.sent).toHaveLength(1)
  })

  test('a changed reset arms again and waits for the new time', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), limitTurn())
    await host.tick()
    const later = '2026-12-18T18:00:00.000Z'
    host.observeTurnEnd(run(), limitTurn(later))
    await host.tick()
    expect(host.records()[0]?.armedKey).toBe(`limit-arm:run-1:3:${Date.parse(later)}`)
    world.now = RESET_MS + 1
    await host.tick()
    expect(world.sent).toEqual([])
    world.now = Date.parse(later) + 1
    await host.tick()
    expect(world.sent.map((sent) => sent.key)).toEqual([
      `limit-resume:run-1:3:${Date.parse(later)}`,
    ])
  })

  test('a cancel, a session that moved on, or a message from the person wins', async () => {
    const cancelled = harness()
    cancelled.host.observeTurnEnd(cancelled.run(), cancelled.limitTurn())
    cancelled.world.state = 'cancelled'
    cancelled.world.now = RESET_MS + 1
    await cancelled.host.tick()
    expect(cancelled.world.sent).toEqual([])
    expect(cancelled.host.records()).toEqual([])

    const moved = harness()
    moved.host.observeTurnEnd(moved.run(), moved.limitTurn())
    moved.world.active = 'run-2'
    moved.world.now = RESET_MS + 1
    await moved.host.tick()
    expect(moved.world.sent).toEqual([])
    expect(moved.host.records()).toEqual([])

    const answered = harness()
    answered.host.observeTurnEnd(answered.run(), answered.limitTurn())
    // The person sent a message: the run works, then its turn ends without a limit.
    answered.world.state = 'working'
    answered.world.now = RESET_MS + 1
    await answered.host.tick()
    answered.host.observeTurnEnd(answered.run(), {
      sessionUpdate: 'prompt_response',
      stopReason: 'end_turn',
    })
    answered.world.state = 'awaiting_input'
    await answered.host.tick()
    expect(answered.world.sent).toEqual([])
    expect(answered.host.records()).toEqual([])
  })

  test('an open approval holds the resume', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), limitTurn())
    world.now = RESET_MS + 1
    world.pending = true
    await host.tick()
    expect(world.sent).toEqual([])
    world.pending = false
    await host.tick()
    expect(world.sent).toHaveLength(1)
  })

  test('only a limit with a reset is recorded; other failures and a stale reset are not resumed', async () => {
    const { host, world, run, limitTurn } = harness()
    host.observeTurnEnd(run(), {
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      failure: providerFailure({ class: 'auth_required' }),
    })
    expect(host.records()).toEqual([])
    host.observeTurnEnd(run(), {
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      failure: providerFailure({ class: 'usage_limit' }),
    })
    await host.tick()
    expect(host.records()).toEqual([])
    // A reset that is not after the failure is the one that already failed.
    world.now = RESET_MS + 1
    host.observeTurnEnd(run(), limitTurn())
    await host.tick()
    expect(host.records()).toEqual([])
    expect(world.sent).toEqual([])
  })

  test('the opt-in is read from the saved preferences and is off unless set to true', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-limit-pref-'))
    dirs.push(dataDir)
    expect(readResumeAfterLimitReset(dataDir)).toBe(false)
    mkdirSync(join(dataDir, 'desktop-state'))
    const file = join(dataDir, 'desktop-state', 'preferences.json')
    writeFileSync(file, JSON.stringify({ resumeAfterLimitReset: 'yes' }))
    expect(readResumeAfterLimitReset(dataDir)).toBe(false)
    writeFileSync(file, JSON.stringify({ resumeAfterLimitReset: true }))
    expect(readResumeAfterLimitReset(dataDir)).toBe(true)
  })
})

// Continuing a structured run once after the usage limit that stopped it resets (adea#403).
//
// The decision is limit-recovery.ts's pure guard; this module is its host half. When a structured
// turn fails with `usage_limit` or `rate_limited` and the provider named a reset, the failure is
// recorded with the run's launch account. A tick re-reads the run, its account's sign-in, the
// person's opt-in and the network, asks the guard, and acts on what it says:
//
// - `arm` records the arm key (the run waits for its reset; a changed reset arms again);
// - `resume` records the resume key BEFORE anything is sent, then hands one "continue" message to
//   the session's own follow-up queue, which sends it only while the run waits for input. A crash
//   between the two leaves a run that is never resumed, never one resumed twice;
// - `wait` (before the reset, or offline) keeps the record; `none` for a reason that cannot change
//   (cancelled, overdue, account changed, stale reset) drops it.
//
// Nothing here changes who pays or which credentials a run uses: the run continues under the
// account it was launched with, or not at all. A removed account, one signed out, or a machine
// sign-in that discovery reports as needed or expired holds the resume until it is fixed (or the
// day after the reset passes). The person's own message, a cancel, or turning the setting off
// wins: their message moves the run on, a cancel ends it, and the switch is read on every tick.
import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HarnessRun } from '../../../../../../packages/types/src/dev-runtime'
import type { RuntimeProviderFailure } from '../../../../../../packages/types/src/dev-runtime-assistant'
import { createDurableJsonStore } from '../host-store'
import { limitRecovery, type LimitRecoveryInput } from './limit-recovery'
import { isProviderFailure } from './provider-failure'
import { RUN_TERMINAL_STATES } from './status'

const STORE_FILE = join('dev-runtime', 'harness', 'limit-recovery.json')
/** One record per run that stopped on a limit; a bound like every host store. */
const RECORDS_MAX = 256
/** How often waiting runs are looked at again: the reset is minutes or hours away. */
const TICK_MS = 30_000

/** The account a run signs in with when it names no isolated profile: the machine's own. */
export const SYSTEM_PROFILE = 'system'

type ProfileState = LimitRecoveryInput['profile']['state']

type LimitRecoveryRecord = Readonly<{
  runId: string
  runtimeSessionId: string
  /** The launch account, as the run recorded it when its turn failed. */
  profileId: string
  /** The failed turn's class and reset; absent once a later turn ended without a limit. */
  failure?: RuntimeProviderFailure
  failedAt?: string
  armedKey?: string
  resumedKey?: string
}>

/** What the host can send a resumed run: exactly one message, through the follow-up queue. */
type LimitRecoverySend = (request: {
  runtimeSessionId: string
  runId: string
  key: string
  prompt: string
}) => Promise<'sent' | 'refused'>

export type LimitRecoveryHostInput = Readonly<{
  dataDir: string
  now: () => number
  run: (runId: string) => HarnessRun | undefined
  /** The session's current active run: a session that moved to another run is not resumed. */
  activeRunId: (runtimeSessionId: string) => string | undefined
  /** The person turned on "Continue after a usage limit resets" (read on every tick). */
  autoResume: () => boolean
  /** The run's account now: signed in, signed out, expired, or removed (`revoked`). */
  profileState: (run: HarnessRun) => Promise<ProfileState>
  /** The provider the run talks to can be reached. */
  online: (run: HarnessRun) => Promise<boolean>
  /** The person still owes the run an answer (an approval or a question). */
  pendingRequest: (runId: string) => boolean
  send: LimitRecoverySend
  log?: (line: string) => void
  /** Tests drive ticks themselves. */
  timer?: false
}>

export type LimitRecoveryHost = Readonly<{
  /** A structured turn ended (`prompt_response`): a limit failure is recorded, anything else settles it. */
  observeTurnEnd(run: HarnessRun, update: Readonly<Record<string, unknown>>): void
  /** Looks at every recorded run once; resolves when what it decided is stored and sent. */
  tick(): Promise<void>
  /** The records, for tests and support (no prompt text, no credentials). */
  records(): readonly LimitRecoveryRecord[]
  dispose(): void
}>

/**
 * Settings › Machines › Providers › "Continue after a usage limit resets": the renderer's saved
 * preferences (`desktop-state/preferences.json`). Off unless the person turned it on; anything
 * missing or malformed is off.
 */
export function readResumeAfterLimitReset(dataDir: string): boolean {
  try {
    const saved: unknown = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    )
    return (
      typeof saved === 'object' &&
      saved !== null &&
      (saved as { resumeAfterLimitReset?: unknown }).resumeAfterLimitReset === true
    )
  } catch {
    return false
  }
}

/** The host each harness family's own provider answers on, for telling offline from online. */
const PROVIDER_HOSTS: Readonly<Record<string, string>> = {
  'claude-code': 'api.anthropic.com',
  codex: 'chatgpt.com',
  gemini: 'generativelanguage.googleapis.com',
  opencode: 'opencode.ai',
}
const REACHABLE_TIMEOUT_MS = 5_000

/**
 * Whether the provider a harness family talks to resolves now: offline holds a resume rather than
 * spending it on a turn that cannot reach anyone. A family with no known host is not held here;
 * its harness reports its own failure.
 */
export async function providerReachable(family: string | undefined): Promise<boolean> {
  const host = family === undefined ? undefined : PROVIDER_HOSTS[family]
  if (host === undefined) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      lookup(host).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), REACHABLE_TIMEOUT_MS)
      }),
    ])
  } catch {
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The refusals that cannot change for this run: its record is dropped. */
const FINAL = new Set(['cancelled', 'overdue', 'stale_reset', 'no_reset', 'profile_changed'])

function isLimit(failure: RuntimeProviderFailure | undefined): failure is RuntimeProviderFailure {
  return failure?.class === 'usage_limit' || failure?.class === 'rate_limited'
}

export function createLimitRecoveryHost(input: LimitRecoveryHostInput): LimitRecoveryHost {
  const store = createDurableJsonStore<LimitRecoveryRecord>({
    file: join(input.dataDir, STORE_FILE),
    schemaVersion: 1,
    label: 'limit recovery',
  })
  const log = (line: string) => {
    try {
      input.log?.(`limit recovery: ${line}`)
    } catch {
      // A failed log line never costs a resume.
    }
  }
  const read = (): LimitRecoveryRecord[] => {
    try {
      return [...store.load().records]
    } catch {
      // An unreadable store was retained aside by the store; nothing is resumed from it.
      return []
    }
  }
  const write = (records: readonly LimitRecoveryRecord[]) => store.save(records.slice(-RECORDS_MAX))
  const update = (runId: string, change: (record: LimitRecoveryRecord) => LimitRecoveryRecord) => {
    write(read().map((record) => (record.runId === runId ? change(record) : record)))
  }
  const drop = (runId: string) => write(read().filter((record) => record.runId !== runId))

  function observeTurnEnd(run: HarnessRun, turn: Readonly<Record<string, unknown>>): void {
    const failure =
      turn['stopReason'] === 'error' && isProviderFailure(turn['failure'])
        ? turn['failure']
        : undefined
    const records = read()
    const prior = records.find((record) => record.runId === run.id)
    if (!isLimit(failure)) {
      // A turn that ended any other way settles the limit; a run resumed once stays resumed.
      if (!prior) return
      if (prior.resumedKey === undefined) drop(run.id)
      else {
        const { failure: _failure, failedAt: _failedAt, ...settled } = prior
        update(run.id, () => settled)
      }
      return
    }
    const next: LimitRecoveryRecord = {
      runId: run.id,
      runtimeSessionId: run.runtimeSessionId,
      profileId: prior?.profileId ?? run.providerProfileId ?? SYSTEM_PROFILE,
      failure,
      failedAt: new Date(input.now()).toISOString(),
      ...(prior?.armedKey !== undefined ? { armedKey: prior.armedKey } : {}),
      ...(prior?.resumedKey !== undefined ? { resumedKey: prior.resumedKey } : {}),
    }
    write([...records.filter((record) => record.runId !== run.id), next])
    void tick()
  }
  let ticking: Promise<void> | undefined
  function tick(): Promise<void> {
    // One pass at a time: a second caller waits for the pass in flight, then runs its own.
    const previous = ticking ?? Promise.resolve()
    const next = previous.then(pass, pass)
    ticking = next.finally(() => {
      if (ticking === next) ticking = undefined
    })
    return next
  }

  async function pass(): Promise<void> {
    for (const record of read()) {
      try {
        await decide(record)
      } catch (error) {
        log(
          `run ${record.runId} was not looked at (${error instanceof Error ? error.message : 'error'})`
        )
      }
    }
  }

  async function decide(record: LimitRecoveryRecord): Promise<void> {
    const run = input.run(record.runId)
    // A run that ended (a cancel included), or a session that moved to another run, is never
    // resumed.
    if (
      !run ||
      RUN_TERMINAL_STATES.includes(run.state) ||
      input.activeRunId(record.runtimeSessionId) !== run.id
    ) {
      drop(record.runId)
      if (run?.state === 'cancelled') log(`run ${record.runId} was cancelled; it will not continue`)
      return
    }
    if (!record.failure || !record.failedAt) return
    // Waiting for input after the failed turn: the run is stopped on the limit. Working or
    // waiting on an approval: something else moved it on.
    const status = run.state === 'awaiting_input' ? 'failed' : 'running'
    const profileId = run.providerProfileId ?? SYSTEM_PROFILE
    const decision = limitRecovery({
      run: {
        runId: run.id,
        generation: run.generation,
        profileId: record.profileId,
        status,
        failure: record.failure,
        failedAt: record.failedAt,
        pendingRequest: input.pendingRequest(run.id),
      },
      profile: {
        id: profileId,
        state: status === 'failed' ? await input.profileState(run) : 'signed_in',
      },
      record: {
        ...(record.armedKey !== undefined ? { armedKey: record.armedKey } : {}),
        ...(record.resumedKey !== undefined ? { resumedKey: record.resumedKey } : {}),
      },
      autoResume: input.autoResume(),
      online: status === 'failed' ? await input.online(run) : true,
      now: input.now(),
    })
    switch (decision.action) {
      case 'arm':
        update(run.id, (current) => ({ ...current, armedKey: decision.key }))
        log(`run ${run.id} waits for its limit to reset at ${decision.resetAt}`)
        // An arm that is already due resumes in the same pass.
        return decide({ ...record, armedKey: decision.key })
      case 'wait':
        return
      case 'none':
        if (FINAL.has(decision.reason)) {
          drop(run.id)
          log(`run ${run.id} will not continue on its own (${decision.reason})`)
        }
        return
      case 'resume': {
        // Stored before the send: a crash after this line can lose the resume, never repeat it.
        update(run.id, (current) => ({ ...current, resumedKey: decision.key }))
        const sent = await input.send({
          runtimeSessionId: run.runtimeSessionId,
          runId: run.id,
          key: decision.key,
          prompt: decision.prompt,
        })
        log(
          sent === 'sent'
            ? `run ${run.id} continued after its limit reset at ${decision.resetAt}`
            : `run ${run.id} could not be continued; it waits for the person`
        )
      }
    }
  }

  const interval =
    input.timer === false
      ? undefined
      : setInterval(() => {
          if (read().length > 0) void tick()
        }, TICK_MS)
  ;(interval as { unref?: () => void } | undefined)?.unref?.()

  return {
    observeTurnEnd,
    tick,
    records: () => read(),
    dispose: () => {
      if (interval) clearInterval(interval)
    },
  }
}

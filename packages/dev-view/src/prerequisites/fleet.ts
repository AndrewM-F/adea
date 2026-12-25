// The controller side of the prerequisite manager: every machine's report keyed by its stable
// machine id, approved installs followed to the end, and the bulk "apply to all compatible
// machines" run. Each machine and each prerequisite is its own job: they run in parallel, and one
// that fails or is offline never holds back another. A reply that arrives after a newer request
// for the same machine is dropped, so switching targets never shows another machine's state.
import type {
  HostPrerequisiteReport,
  PrerequisiteId,
  PrerequisiteMode,
} from '@adea-ai/types/dev-runtime'

import { createCurrentSignal } from '../current-signal'
import type { PrerequisitePort } from './client'
import {
  modeReadiness,
  planPrerequisiteApply,
  type MachineApplyPlan,
  type PrerequisiteAction,
} from './model'

export type MachinePrerequisiteState = Readonly<{
  report?: HostPrerequisiteReport
  loading: boolean
  /** Plain words for the last failed request; the last report stays, as last known. */
  error?: string
}>

export type ApplyOutcome = Readonly<{
  machineId: string
  /** `ready`: nothing to install. `installed`: every planned install finished. */
  result: 'ready' | 'installed' | 'needs_attention' | 'skipped' | 'failed'
}>

const POLL_MS = 1_200
/** The longest installer (Docker Sandboxes through Homebrew) gets 15 minutes; stop a bit after. */
const FOLLOW_LIMIT_MS = 16 * 60_000

/** Status reads in a row that may go unanswered before an install is no longer followed. */
const MISSED_READS = 5

const message = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : 'That machine did not answer.'

const running = (report: HostPrerequisiteReport | undefined, id: PrerequisiteId) =>
  report?.prerequisites.find((item) => item.id === id)?.job.state === 'running'

export function createPrerequisiteFleet(
  options: Readonly<{
    /** The port for a machine id, or undefined when that machine is not reachable. */
    port: (machineId: string) => PrerequisitePort | undefined
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  }>
) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const now = options.now ?? Date.now
  const [states, setStates] = createCurrentSignal<
    Readonly<Record<string, MachinePrerequisiteState>>
  >({})
  const generations = new Map<string, number>()

  /** Why the last thing a person asked of a machine was refused; a status read never clears it. */
  const refusals = new Map<string, string>()

  const update = (machineId: string, change: Partial<MachinePrerequisiteState>) =>
    setStates((current) => {
      const { error: _previous, ...rest } = current[machineId] ?? { loading: false }
      const refused = refusals.get(machineId)
      const next = { ...rest, ...(refused ? { error: refused } : {}), ...change }
      return { ...current, [machineId]: next as MachinePrerequisiteState }
    })

  /**
   * Runs one request for a machine; its answer lands only if no newer request started since. What
   * a person `asked` for tells its refusal in any case: a status read following another install
   * must not hide it. An install its answer shows running is followed, whoever started it.
   */
  async function request(
    machineId: string,
    call: (port: PrerequisitePort) => Promise<HostPrerequisiteReport>,
    asked = true
  ): Promise<HostPrerequisiteReport | undefined> {
    if (asked) refusals.delete(machineId)
    const generation = (generations.get(machineId) ?? 0) + 1
    generations.set(machineId, generation)
    const port = options.port(machineId)
    if (!port) {
      update(machineId, { loading: false, error: 'That machine is not connected.' })
      return undefined
    }
    update(machineId, { loading: true })
    try {
      const report = await call(port)
      if (generations.get(machineId) === generation) update(machineId, { report, loading: false })
      for (const item of report.prerequisites)
        if (item.job.state === 'running') void follow(machineId, item.id, report)
      return report
    } catch (error) {
      if (asked) refusals.set(machineId, message(error))
      if (generations.get(machineId) === generation)
        update(machineId, { loading: false, error: message(error) })
      else if (asked) update(machineId, {})
      return undefined
    }
  }

  /** Starts an approved install on one machine and follows it until its job ends. */
  async function install(
    machineId: string,
    id: PrerequisiteId
  ): Promise<HostPrerequisiteReport | undefined> {
    const report = await request(machineId, (port) => port.install(id))
    return report && running(report, id) ? follow(machineId, id, report) : report
  }

  /** The installs followed now; a second follower would only ask twice as often. */
  const followed = new Map<string, Promise<HostPrerequisiteReport | undefined>>()

  function follow(
    machineId: string,
    id: PrerequisiteId,
    first: HostPrerequisiteReport
  ): Promise<HostPrerequisiteReport | undefined> {
    const key = `${machineId}\n${id}`
    const current =
      followed.get(key) ?? poll(machineId, id, first).finally(() => followed.delete(key))
    followed.set(key, current)
    return current
  }

  async function poll(
    machineId: string,
    id: PrerequisiteId,
    first: HostPrerequisiteReport
  ): Promise<HostPrerequisiteReport | undefined> {
    let report: HostPrerequisiteReport | undefined = first
    const deadline = now() + FOLLOW_LIMIT_MS
    let missed = 0
    while (report && running(report, id) && now() < deadline) {
      await sleep(POLL_MS)
      const next = await request(machineId, (port) => port.status(), false)
      // One read that failed says nothing about the job: it is still followed.
      missed = next ? 0 : missed + 1
      if (next || missed >= MISSED_READS) report = next
    }
    return report
  }

  const fleet = {
    /** A machine's state. Reactive. */
    state: (machineId: string): MachinePrerequisiteState =>
      states()[machineId] ?? { loading: false },
    /**
     * Reads every listed machine in parallel; `recheck` probes again instead of using the cache.
     * An install already running there (Settings closed and opened again, another device) is
     * followed to its end, in the background.
     */
    async refresh(
      machineIds: readonly string[],
      refreshOptions: Readonly<{ recheck?: boolean }> = {}
    ): Promise<void> {
      await Promise.allSettled(
        machineIds.map((machineId) => {
          if (refreshOptions.recheck) refusals.delete(machineId)
          return request(
            machineId,
            (port) => port.status(refreshOptions.recheck ? { refresh: true } : undefined),
            false
          )
        })
      )
    },
    install,
    cancel: (machineId: string, id: PrerequisiteId) =>
      request(machineId, (port) => port.cancel(id)),
    defer: (machineId: string, id: PrerequisiteId, deferred: boolean) =>
      request(machineId, (port) => port.defer(id, deferred)),
    /** What a row's action button does. */
    async act(machineId: string, id: PrerequisiteId, action: PrerequisiteAction): Promise<void> {
      if (action === 'install' || action === 'retry') await install(machineId, id)
      else if (action === 'cancel') await fleet.cancel(machineId, id)
      else if (action === 'defer') await fleet.defer(machineId, id, true)
      else if (action === 'undefer') await fleet.defer(machineId, id, false)
      else if (action === 'recheck') await fleet.refresh([machineId], { recheck: true })
    },
    /** The bulk plan over the reports known now (see `planPrerequisiteApply`). */
    plan(
      machineIds: readonly string[],
      mode: PrerequisiteMode,
      overrides: Readonly<Record<string, PrerequisiteMode>> = {}
    ): readonly MachineApplyPlan[] {
      return planPrerequisiteApply(
        machineIds.map((machineId) => {
          const report = states()[machineId]?.report
          return report ? { machineId, report } : { machineId }
        }),
        mode,
        overrides
      )
    },
    /**
     * Runs the approved installs of a plan: every compatible machine at once, each prerequisite
     * as its own job. Incompatible machines are skipped. The answer is per machine.
     */
    async apply(plans: readonly MachineApplyPlan[]): Promise<readonly ApplyOutcome[]> {
      return Promise.all(
        plans.map(async (plan): Promise<ApplyOutcome> => {
          if (!plan.compatible) return { machineId: plan.machineId, result: 'skipped' }
          if (plan.installs.length === 0)
            return {
              machineId: plan.machineId,
              result: plan.readiness === 'ready' ? 'ready' : 'needs_attention',
            }
          const reports = await Promise.all(plan.installs.map((id) => install(plan.machineId, id)))
          if (reports.some((report) => report === undefined))
            return { machineId: plan.machineId, result: 'failed' }
          const readiness = modeReadiness(fleet.state(plan.machineId).report, plan.mode)
          return {
            machineId: plan.machineId,
            result:
              readiness === 'ready'
                ? 'installed'
                : readiness === 'failed'
                  ? 'failed'
                  : 'needs_attention',
          }
        })
      )
    },
  }
  return fleet
}

export type PrerequisiteFleet = ReturnType<typeof createPrerequisiteFleet>

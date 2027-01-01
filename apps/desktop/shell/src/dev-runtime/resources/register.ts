// Production registrar for the #424 runtime resource surface: process/port/
// metrics/retained-data/usage listing plus the SAFE stop path.
//
// Supervised stop/restart requires a durable launch record and matching live
// supervision identity. The session inventory can also show read-only Herdr
// observations: Core retains sole authority for ending its terminals.
// Every supervised destructive operation is a plan/commit pair bound to the
// envelope resource `{kind:'process', id: processRecordId, generation}`; the
// commit re-checks the binding, the live generation, and the plan digest, and
// then goes through the supervision engine's own public API — the engine
// re-proves the launch identity immediately before any signal (TM-004). This
// module never signals a PID directly and never inspects processes to decide
// ownership.
//
// The supervision engine is consumed read-only (snapshot + the shared durable
// record journal) through a narrow structural view; when no engine is bound
// the listing surfaces truthful emptiness and stop fails closed with
// `capability_unavailable`.
import { ExpiringMap } from '../bounded-map'
import { createHash, randomUUID } from 'node:crypto'

import type {
  DevCommand,
  DevError,
  DevOperation,
  JanitorCommitResult,
  JanitorMeasurePage,
  JanitorPlan,
  JanitorScanReport,
  MutationPlan,
  PortRecord,
  ProcessRecord,
  ResourcePreferencesInput,
  RetainedDataRecord,
  ResourceSnapshot,
  Scope,
  UsageRecord,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { ExitedRecord, ProcessIdentity, SupervisionRecord } from '../../supervision/records'
import type {
  ComponentState,
  SupervisionResult,
  SupervisionSnapshot,
} from '../../supervision/supervisor'
import type { UsageService } from '../usage/service'
import type { ForeignStopAuthority } from './foreign-stop'
import type { MachineInventory } from './machine-inventory'
import { createMetricsHistory, type MetricsHistory, type ResourceSample } from './metrics'
import { createMemoryResourcePreferenceStore, type ResourcePreferenceStore } from './preferences'
import type { TerminalProcessObservation } from './terminal-processes'
import type { WorktreeStorage } from './worktree-storage'
import { page, paginate } from '../listing-page'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

const PLAN_TTL_MS = 10 * 60_000
/** Exited launch records stay visible (as `exited`) for this window. */
const EXITED_VISIBLE_MS = 60 * 60_000

/** Narrow read-only view of the supervision engine this registrar needs. The
 * production composition passes the real supervisor; tests script this. */
export type ResourcesSupervisionView = Readonly<{
  snapshot(): SupervisionSnapshot
  requestStop(
    componentId: string
  ): SupervisionResult<{ confirmationId: string; generation: number }>
  stop(
    componentId: string,
    opts?: { generation?: number; confirmationId?: string; escalate?: boolean }
  ): Promise<SupervisionResult<ExitedRecord>>
  /** Stops the component (re-proving its identity) and relaunches it from its
   * manifest command as a new generation. Absent: restart is unavailable. */
  restart?(componentId: string): Promise<SupervisionResult<unknown>>
}>

type ResourceOwnerBinding = Readonly<{
  ownerKind: ProcessRecord['ownerKind']
  ownerId: string
  runtimeSessionId?: string
  worktreeId?: string
}>

/** Port-inventory seam (#422 surface, consumed read-only). */
type ResourcePortSource = Readonly<{
  snapshot(): Promise<{
    ports: readonly PortRecord[]
    observedAt: string
  }>
}>

export type RegisterResourcesRuntimeInput = {
  authority: ChannelAuthority
  scope: Scope
  supervision?: ResourcesSupervisionView
  /** The same durable journal the supervision engine appends to; inventory
   * entries are proven from it (launch + exit records). */
  supervisionRecords?: { list(): readonly SupervisionRecord[] }
  /** Loopback port projection (the #422 inventory). */
  ports?: ResourcePortSource
  sessionPorts?: (
    sessionId: string,
    worktreeId?: string
  ) => Promise<readonly PortRecord[] | undefined>
  /** Retained-data breakdown source (terminal/checkpoint/template caches…);
   * absent stays an empty, truthful breakdown. */
  retainedData?: () => readonly RetainedDataRecord[]
  /** Usage adapter cache; absent stays an empty, truthful listing. */
  usage?: UsageService
  /** Maps a supervised component onto its project/session/worktree owner. */
  resolveOwner?: (componentId: string) => ResourceOwnerBinding | undefined
  /** Samples OS metrics for the given PIDs (bounded, pull-based). Failures
   * leave the metric history empty — never fabricated zeros. */
  sampleProcesses?: (
    pids: readonly number[]
  ) => Promise<readonly ResourceSample[]> | readonly ResourceSample[]
  terminalProcesses?: (
    runtimeSessionId: string,
    worktreeId?: string
  ) => Promise<readonly TerminalProcessObservation[]>
  metrics?: MetricsHistory
  /** Machine-wide foreign inventory (`machine` coverage); absent lists none. */
  machine?: MachineInventory
  /** The user-confirmed foreign stop path; absent fails closed. */
  foreignStop?: ForeignStopAuthority
  /** Lazy per-worktree disk measurement; absent lists nothing. */
  worktreeStorage?: WorktreeStorage
  /** Machine-wide janitor (scan, bounded sizing, explicit plan/commit
   * cleanup); absent fails closed with `capability_unavailable`. */
  janitor?: {
    scan(phase?: 'all' | 'junk' | 'repositories' | 'stop'): Promise<JanitorScanReport>
    measure(ids: readonly string[]): Promise<JanitorMeasurePage>
    plan(
      body: Readonly<{ itemIds: readonly string[]; expectedGeneration: number }>
    ): Promise<JanitorPlan>
    commit(
      body: Readonly<{ planId: string; planDigest: string }>,
      resource: Readonly<{ kind: string; id: string; generation: number }>
    ): Promise<JanitorCommitResult>
  }
  /** Resource settings; absent keeps defaults and refuses updates. */
  preferences?: ResourcePreferenceStore
  now?: () => number
  randomId?: () => string
}

type SupervisionComponent = SupervisionSnapshot['components'][number]

type ProvenLaunch = {
  processRecordId: string
  componentId: string
  generation: number
  identity: ProcessIdentity
  processGroup: string
  startedAt: string
  exited: { at: string; expected: boolean } | undefined
}

type RestartPlanEntry = {
  plan: MutationPlan
  componentId: string
  processRecordId: string
  identity: ProcessIdentity
  boundGeneration: number
  expiresAt: number
}

type StopPlanEntry = {
  plan: MutationPlan
  componentId: string
  processRecordId: string
  identity: ProcessIdentity
  boundGeneration: number
  confirmationId: string
  reason: string
  escalate: boolean
  expiresAt: number
}

const SUPERVISION_ERROR_CODES: ReadonlyMap<string, DevError['code']> = new Map([
  ['not_found', 'not_found'],
  ['invalid_state', 'invalid_state'],
  ['capability_unavailable', 'capability_unavailable'],
  ['crash_loop', 'crash_loop'],
  ['ownership_unproven', 'ownership_unproven'],
  ['stale_generation', 'stale_generation'],
  ['already_completed', 'already_completed'],
  ['spawn_failed', 'spawn_failed'],
  ['sidecar_incompatible', 'sidecar_incompatible'],
  ['confirmation_required', 'auth_required'],
  // The engine's stop confirmation expired or was consumed: the plan is no
  // longer provable and the caller must re-plan.
  ['confirmation_invalid', 'plan_stale'],
  // The stop was signalled but exit was not observed inside the window; the
  // launch record is retained and a retry may escalate.
  ['stop_unconfirmed', 'timeout'],
])

function mapSupervisionError(failure: { code: string; message: string }): DevError {
  const code = SUPERVISION_ERROR_CODES.get(failure.code) ?? 'invalid_state'
  return devError(code, failure.message, code === 'timeout')
}

function sameIdentity(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return (
    a.pid === b.pid &&
    a.pidStartIdentity === b.pidStartIdentity &&
    a.executableIdentity === b.executableIdentity
  )
}

/** Canonical plan digest: key order is sorted so the same facts always
 * produce the same digest across plan/commit. */
function digestPlan(facts: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify(facts, Object.keys(facts).toSorted()))
    .digest('hex')
}

function processStateFromComponent(state: ComponentState): ProcessRecord['state'] {
  if (state === 'stopping') return 'stopping'
  if (state === 'running' || state === 'draining') return 'running'
  return 'unknown'
}

/** How long `dev.resources.usage` waits for stale sources before serving the cache. */
const USAGE_LISTING_WAIT_MS = 2_000

/** Waits for `job` up to `ms`; never rejects (a failed refresh is recorded by the source). */
async function settledWithin(job: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    job.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ])
  clearTimeout(timer)
}

/** What a person reads in Junk & leftovers where it does not run. */
const JANITOR_UNAVAILABLE = 'Junk & leftovers works on Mac computers only.'

export function registerResourcesRuntime(input: RegisterResourcesRuntimeInput): {
  commands: readonly DevOperation[]
  registeredCommands: number
  metrics: MetricsHistory
  /** Live PIDs of proven, running Adea launches (never listed as foreign). */
  ownedPids(): ReadonlySet<number>
} {
  const now = input.now ?? Date.now
  const randomId = input.randomId ?? randomUUID
  const metrics = input.metrics ?? createMetricsHistory({ now })
  const metricsEpochBase = randomUUID()
  /** Restarts mint a new base; an out-of-order append bumps the revision so a
   * timestamp delta cursor can never silently miss a back-dated point. */
  const currentMetricsEpoch = () => `${metricsEpochBase}:${metrics.orderingRevision?.() ?? 0}`
  const stopPlans = new ExpiringMap<StopPlanEntry>(now)
  const restartPlans = new ExpiringMap<RestartPlanEntry>(now)
  /** Read-only defaults when no durable store is bound (updates refuse). */
  const defaultPreferences = createMemoryResourcePreferenceStore({ now })
  /** Unconfirmed stops per launch: the next plan for the same launch
   * escalates to SIGKILL inside the engine's bounded window (explicit
   * escalation after a graceful window was already tried). */
  const stopAttempts = new Map<string, number>()

  function requireProcessResource(command: DevCommand, processRecordId: string): void {
    if (command.resource === undefined) {
      throw devError('identity_mismatch', 'operation requires a process resource binding')
    }
    if (command.resource.kind !== 'process') {
      throw devError('identity_mismatch', 'resource kind must be process')
    }
    if (command.resource.id !== processRecordId) {
      throw devError('identity_mismatch', 'resource id does not match the request body')
    }
  }

  /** Rebuild the proven launch inventory: durable journal records joined
   * against the live supervision snapshot. A launch whose journal identity no
   * longer matches the live snapshot (reused PID, replaced executable, stale
   * generation) is listed as `unknown` at best and never as stoppable.
   * `live` is the snapshot's component index, built once per inventory pass —
   * the join is linear in journal + components (#596), not quadratic. */
  function provenLaunches(live: ReadonlyMap<string, SupervisionComponent>): ProvenLaunch[] {
    if (!input.supervision || !input.supervisionRecords) return []
    const latest = new Map<string, ProvenLaunch>()
    for (const record of input.supervisionRecords.list()) {
      if (record.kind === 'launched') {
        latest.set(record.componentId, {
          processRecordId: record.processRecordId,
          componentId: record.componentId,
          generation: record.generation,
          identity: record.identity,
          processGroup: record.processGroup,
          startedAt: record.at,
          exited: undefined,
        })
        continue
      }
      const existing = latest.get(record.componentId)
      if (existing && existing.processRecordId === record.processRecordId) {
        existing.exited = { at: record.at, expected: record.expected }
      }
    }
    const horizon = now() - EXITED_VISIBLE_MS
    const proven: ProvenLaunch[] = []
    for (const launch of latest.values()) {
      const component = live.get(launch.componentId)
      if (launch.exited) {
        if (Date.parse(launch.exited.at) >= horizon) proven.push(launch)
        continue
      }
      if (
        component?.launch != null &&
        component.launch.identity.pid === launch.identity.pid &&
        component.launch.identity.pidStartIdentity === launch.identity.pidStartIdentity &&
        component.launch.identity.executableIdentity === launch.identity.executableIdentity &&
        component.generation === launch.generation
      ) {
        proven.push(launch)
        continue
      }
      // A launched record with no exit and no matching live process: the
      // engine owns the verdict — surface it as unproven (`unknown`), never
      // as running.
      proven.push(launch)
    }
    return proven
  }

  function toProcessRecord(
    launch: ProvenLaunch,
    live: ReadonlyMap<string, SupervisionComponent>
  ): ProcessRecord {
    const owner = input.resolveOwner?.(launch.componentId)
    const component = live.get(launch.componentId)
    let state: ProcessRecord['state']
    if (launch.exited) state = 'exited'
    else if (
      component?.launch != null &&
      component.launch.identity.pid === launch.identity.pid &&
      component.launch.identity.pidStartIdentity === launch.identity.pidStartIdentity &&
      component.launch.identity.executableIdentity === launch.identity.executableIdentity &&
      component.generation === launch.generation
    )
      state = processStateFromComponent(component.state)
    else state = 'unknown'
    return {
      id: launch.processRecordId,
      scope: input.scope,
      ...(owner?.runtimeSessionId !== undefined
        ? { runtimeSessionId: owner.runtimeSessionId }
        : {}),
      ...(owner?.worktreeId !== undefined ? { worktreeId: owner.worktreeId } : {}),
      ownerKind: owner?.ownerKind ?? 'bootstrap',
      ownerId: owner?.ownerId ?? launch.componentId,
      pid: launch.identity.pid,
      startIdentity: launch.identity.pidStartIdentity,
      executableIdentity: launch.identity.executableIdentity,
      processGroupIdentity: launch.processGroup,
      generation: launch.generation,
      state,
    }
  }

  function inventory(): { records: ProcessRecord[]; byId: Map<string, ProvenLaunch> } {
    if (!input.supervision || !input.supervisionRecords) {
      return { records: [], byId: new Map() }
    }
    // One live-component index per inventory pass; every launch projection
    // reads it instead of re-scanning the snapshot (#596: the per-launch
    // snapshot().components.find() scan made each pass quadratic).
    const live = new Map(input.supervision.snapshot().components.map((c) => [c.id, c]))
    const launches = provenLaunches(live)
    const byId = new Map(launches.map((launch) => [launch.processRecordId, launch]))
    const records = launches
      .map((launch) => toProcessRecord(launch, live))
      .toSorted((left, right) => left.id.localeCompare(right.id))
    return { records, byId }
  }

  async function portsForScope(): Promise<readonly PortRecord[]> {
    if (!input.ports) return []
    const snapshot = await input.ports.snapshot()
    return snapshot.ports.filter((record) => sameScope(record.scope, input.scope))
  }

  function recordSample(record: ProcessRecord, sample: ResourceSample): void {
    metrics.recordSample(
      {
        ownerId: record.id,
        processRecordId: record.id,
        runtimeSessionId: record.runtimeSessionId,
        worktreeId: record.worktreeId,
        generation: record.generation,
        startIdentity: record.startIdentity,
      },
      sample
    )
  }

  async function sampleIntoHistory(): Promise<void> {
    if (!input.sampleProcesses) return
    const records = inventory().records.filter((record) => record.state === 'running')
    if (records.length === 0) return
    let samples: readonly ResourceSample[]
    try {
      samples = await input.sampleProcesses(records.map((record) => record.pid))
    } catch {
      // Sampling is best-effort observation; absence is truthful.
      return
    }
    const byPid = new Map(samples.map((sample) => [sample.pid, sample]))
    if (byPid.size === 0) return
    // A PID-only observation is not proof of launch identity after an asynchronous sampler.
    // Re-prove immediately, before unrelated machine observation can skew metric timestamps.
    const currentById = new Map(inventory().records.map((record) => [record.id, record]))
    for (const record of records) {
      const sample = byPid.get(record.pid)
      const current = currentById.get(record.id)
      if (
        !sample ||
        current?.state !== 'running' ||
        current.pid !== record.pid ||
        current.generation !== record.generation ||
        current.startIdentity !== record.startIdentity ||
        current.executableIdentity !== record.executableIdentity
      )
        continue
      recordSample(record, sample)
    }
  }

  const handlers: Partial<
    Record<DevOperation, (command: DevCommand) => Promise<unknown> | unknown>
  > = {
    'dev.resources.snapshot': async (command) => {
      const body = devOperationDecoders['dev.resources.snapshot'].request(command.body)
      await sampleIntoHistory()
      const coverage = input.preferences?.current().coverage ?? 'machine'
      const machine =
        input.machine && coverage === 'machine' ? await input.machine.observe() : undefined
      const metricsEpoch = currentMetricsEpoch()
      const metricsSince = body.metricsSince as string | undefined
      const requestedMetricsEpoch = body.metricsEpoch as string | undefined
      // An explicit delta cursor asks only for points at or after `metricsSince`
      // (inclusive, matching `dev.resources.metrics.from`). A restart or a
      // history-order break changes the epoch: reply with the full listing so
      // the caller replaces its retained history instead of merging stale data.
      const resetMetrics =
        metricsSince !== undefined &&
        requestedMetricsEpoch !== undefined &&
        requestedMetricsEpoch !== metricsEpoch
      const listedMetrics =
        metricsSince === undefined || resetMetrics
          ? metrics.list()
          : metrics.list({ fromMs: Date.parse(metricsSince) })
      const snapshot: ResourceSnapshot = {
        processes: inventory().records,
        ports: await portsForScope(),
        metrics: listedMetrics,
        retainedData: input.retainedData?.() ?? [],
        ...(machine ? { foreign: machine.foreign, machine: machine.machine } : {}),
        // A default full snapshot keeps the pre-delta reply shape so older
        // strict client decoders keep accepting it during version skew.
        ...(metricsSince !== undefined || requestedMetricsEpoch !== undefined
          ? { metricsEpoch }
          : {}),
        observedAt: new Date(now()).toISOString(),
      }
      return snapshot
    },

    'dev.resources.processes': async (command) => {
      const body = devOperationDecoders['dev.resources.processes'].request(command.body)
      const runtimeSessionId = body.runtimeSessionId as string | undefined
      const worktreeId = body.worktreeId as string | undefined
      const terminals =
        runtimeSessionId === undefined
          ? []
          : ((await input.terminalProcesses?.(runtimeSessionId, worktreeId)) ?? [])
      const records = [...inventory().records, ...terminals.map(({ record }) => record)]
        .filter(
          (record) =>
            (runtimeSessionId === undefined || record.runtimeSessionId === runtimeSessionId) &&
            (worktreeId === undefined || record.worktreeId === worktreeId)
        )
        .toSorted((left, right) => left.id.localeCompare(right.id))
      const { slice, nextCursor } = paginate(
        records,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    'dev.resources.ports': async (command) => {
      const body = devOperationDecoders['dev.resources.ports'].request(command.body)
      const sessionId = body.runtimeSessionId as string | undefined
      const sessionPorts =
        sessionId === undefined
          ? undefined
          : await input.sessionPorts?.(sessionId, body.worktreeId as string | undefined)
      const ports = sessionPorts ?? (await portsForScope())
      const records = ports.filter(
        (record) =>
          sameScope(record.scope, input.scope) &&
          (sessionId === undefined || record.runtimeSessionId === sessionId)
      )
      const { slice, nextCursor } = paginate(
        records,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    'dev.resources.metrics': async (command) => {
      const body = devOperationDecoders['dev.resources.metrics'].request(command.body)
      if (
        input.terminalProcesses &&
        typeof body.runtimeSessionId === 'string' &&
        body.cursor === undefined
      ) {
        const observations = await input.terminalProcesses(
          body.runtimeSessionId,
          body.worktreeId as string | undefined
        )
        for (const { record, sample } of observations) recordSample(record, sample)
      }
      const points = metrics.list({
        ...(body.runtimeSessionId !== undefined
          ? { runtimeSessionId: body.runtimeSessionId as string }
          : {}),
        ...(body.worktreeId !== undefined ? { worktreeId: body.worktreeId as string } : {}),
        ...(body.from !== undefined ? { fromMs: Date.parse(body.from as string) } : {}),
        ...(body.to !== undefined ? { toMs: Date.parse(body.to as string) } : {}),
      })
      const { slice, nextCursor } = paginate(
        points,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    'dev.resources.retainedData': (command) => {
      const body = devOperationDecoders['dev.resources.retainedData'].request(command.body)
      const records = (input.retainedData?.() ?? []).filter(
        (record) =>
          (body.worktreeId === undefined || record.ownerId === (body.worktreeId as string)) &&
          (body.runtimeSessionId === undefined ||
            record.scope === undefined ||
            sameScope(record.scope, input.scope))
      )
      const { slice, nextCursor } = paginate(
        records,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    'dev.resources.usage': async (command) => {
      const body = devOperationDecoders['dev.resources.usage'].request(command.body)
      // A slow source (a ccusage scan takes about a minute) must not hold the listing: wait briefly,
      // then serve what is cached; the refresh keeps running and the next listing shows it.
      if (input.usage) await settledWithin(input.usage.refreshStale(), USAGE_LISTING_WAIT_MS)
      const records: readonly UsageRecord[] =
        input.usage?.list(body.provider as string | undefined) ?? []
      const { slice, nextCursor } = paginate(
        records,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    'dev.resources.stopPlan': (command) => {
      const body = devOperationDecoders['dev.resources.stopPlan'].request(command.body)
      const processRecordId = body.processRecordId as string
      requireProcessResource(command, processRecordId)
      if (!input.supervision) {
        throw devError(
          'capability_unavailable',
          'no supervision engine is bound; process ownership cannot be proven'
        )
      }
      const launch = inventory().byId.get(processRecordId)
      if (!launch) throw devError('not_found', 'no proven launch record for this process id')
      if (launch.exited) {
        throw devError('already_completed', 'this launch record has already exited')
      }
      if (command.resource!.generation !== launch.generation) {
        throw devError('stale_generation', 'resource generation does not match the launch record')
      }
      const confirmation = input.supervision.requestStop(launch.componentId)
      if (!confirmation.ok) throw mapSupervisionError(confirmation)
      const reason = body.reason as string
      const digest = digestPlan({
        componentId: launch.componentId,
        confirmationId: confirmation.value.confirmationId,
        executableIdentity: launch.identity.executableIdentity,
        generation: launch.generation,
        pid: launch.identity.pid,
        pidStartIdentity: launch.identity.pidStartIdentity,
        processGroup: launch.processGroup,
        processRecordId,
        reason,
      })
      const attempts = stopAttempts.get(processRecordId) ?? 0
      const plan: MutationPlan = {
        id: randomId(),
        operation: 'dev.resources.stopCommit',
        scope: input.scope,
        resource: {
          kind: 'process',
          id: processRecordId,
          generation: launch.generation,
        },
        factVersions: { launchDigest: digest },
        steps: [
          {
            id: 'stop',
            kind: 'stop_owned_resource',
            targetId: launch.componentId,
            dependsOn: [],
          },
        ],
        blockers: [],
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
      }
      stopPlans.set(plan.id, {
        plan,
        componentId: launch.componentId,
        processRecordId,
        identity: launch.identity,
        boundGeneration: launch.generation,
        confirmationId: confirmation.value.confirmationId,
        reason,
        // A previous unconfirmed stop means the graceful window already
        // failed once for this launch: the retry escalates explicitly.
        escalate: attempts >= 1,
        expiresAt: now() + PLAN_TTL_MS,
      })
      return plan
    },

    'dev.resources.stopCommit': async (command) => {
      const body = devOperationDecoders['dev.resources.stopCommit'].request(command.body)
      if (command.resource === undefined) {
        throw devError('identity_mismatch', 'operation requires a process resource binding')
      }
      const entry = liveStopPlan(body.planId as string)
      requireProcessResource(command, entry.processRecordId)
      // The envelope resource generation MUST equal the plan's bound target
      // generation before the digest or any side effect is evaluated.
      if (entry.boundGeneration !== command.resource.generation) {
        throw devError('stale_generation', 'the plan is bound to another launch generation')
      }
      if ((body.planDigest as string) !== entry.plan.digest) {
        throw devError('invalid_state', 'the plan digest does not match the staged plan')
      }
      if (!input.supervision) {
        throw devError(
          'capability_unavailable',
          'no supervision engine is bound; process ownership cannot be proven'
        )
      }
      // Pre-flight: the launch this plan bound to must still be the proven
      // inventory entry (the engine re-proves again internally right before
      // any signal — this is defense in depth, not the ownership proof).
      const current = inventory().byId.get(entry.processRecordId)
      if (current?.exited) {
        stopPlans.delete(entry.plan.id)
        throw devError('already_completed', 'this launch record has already exited')
      }
      if (!current || !sameIdentity(current.identity, entry.identity)) {
        stopPlans.delete(entry.plan.id)
        throw devError('ownership_unproven', 'the launch record is no longer provably current')
      }
      const outcome = await input.supervision.stop(entry.componentId, {
        generation: entry.boundGeneration,
        confirmationId: entry.confirmationId,
        escalate: entry.escalate,
      })
      if (!outcome.ok) {
        // A grace window that expired without observed exit counts as an
        // attempt: the next plan for this launch escalates explicitly.
        if (outcome.code === 'stop_unconfirmed') {
          stopAttempts.set(
            entry.processRecordId,
            (stopAttempts.get(entry.processRecordId) ?? 0) + 1
          )
        }
        throw mapSupervisionError(outcome)
      }
      stopPlans.delete(entry.plan.id)
      // The launch is over: a relaunched server gets its own graceful first stop.
      stopAttempts.delete(entry.processRecordId)
      const live = new Map(input.supervision.snapshot().components.map((c) => [c.id, c]))
      return toProcessRecord(
        {
          ...current,
          exited: { at: outcome.value.at, expected: outcome.value.expected },
        },
        live
      )
    },

    'dev.resources.restartPlan': (command) => {
      const body = devOperationDecoders['dev.resources.restartPlan'].request(command.body)
      const processRecordId = body.processRecordId as string
      requireProcessResource(command, processRecordId)
      if (!input.supervision?.restart) {
        throw devError(
          'capability_unavailable',
          'no supervision engine with restart is bound; this process cannot be restarted'
        )
      }
      const launch = inventory().byId.get(processRecordId)
      if (!launch) throw devError('not_found', 'no proven launch record for this process id')
      if (launch.exited) {
        throw devError('already_completed', 'this launch record has already exited')
      }
      if (command.resource!.generation !== launch.generation) {
        throw devError('stale_generation', 'resource generation does not match the launch record')
      }
      const digest = digestPlan({
        componentId: launch.componentId,
        executableIdentity: launch.identity.executableIdentity,
        generation: launch.generation,
        pid: launch.identity.pid,
        pidStartIdentity: launch.identity.pidStartIdentity,
        processGroup: launch.processGroup,
        processRecordId,
        reason: body.reason as string,
      })
      const plan: MutationPlan = {
        id: randomId(),
        operation: 'dev.resources.restartCommit',
        scope: input.scope,
        resource: { kind: 'process', id: processRecordId, generation: launch.generation },
        factVersions: { launchDigest: digest },
        steps: [
          { id: 'stop', kind: 'stop_owned_resource', targetId: launch.componentId, dependsOn: [] },
          {
            id: 'relaunch',
            kind: 'relaunch_owned_resource',
            targetId: launch.componentId,
            dependsOn: ['stop'],
          },
        ],
        blockers: [],
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
      }
      restartPlans.set(plan.id, {
        plan,
        componentId: launch.componentId,
        processRecordId,
        identity: launch.identity,
        boundGeneration: launch.generation,
        expiresAt: now() + PLAN_TTL_MS,
      })
      return plan
    },

    'dev.resources.restartCommit': async (command) => {
      const body = devOperationDecoders['dev.resources.restartCommit'].request(command.body)
      if (command.resource === undefined) {
        throw devError('identity_mismatch', 'operation requires a process resource binding')
      }
      const planId = body.planId as string
      const entry = restartPlans.get(planId)
      if (!entry || entry.expiresAt <= now()) {
        restartPlans.delete(planId)
        throw devError('plan_stale', 'the plan is unknown, expired, or already consumed')
      }
      requireProcessResource(command, entry.processRecordId)
      if (entry.boundGeneration !== command.resource.generation) {
        throw devError('stale_generation', 'the plan is bound to another launch generation')
      }
      if ((body.planDigest as string) !== entry.plan.digest) {
        throw devError('invalid_state', 'the plan digest does not match the staged plan')
      }
      restartPlans.delete(planId)
      if (!input.supervision?.restart) {
        throw devError(
          'capability_unavailable',
          'no supervision engine with restart is bound; this process cannot be restarted'
        )
      }
      // The engine restarts by component id without a generation fence, so the
      // fence is enforced here: the bound launch must still be the proven,
      // running entry with the same identity.
      const current = inventory().byId.get(entry.processRecordId)
      if (current?.exited) {
        throw devError('already_completed', 'this launch record has already exited')
      }
      if (
        !current ||
        current.generation !== entry.boundGeneration ||
        !sameIdentity(current.identity, entry.identity)
      ) {
        throw devError('ownership_unproven', 'the launch record is no longer provably current')
      }
      const outcome = await input.supervision.restart(entry.componentId)
      if (!outcome.ok) throw mapSupervisionError(outcome)
      const after = inventory()
      const relaunch = [...after.byId.values()].find(
        (launch) =>
          launch.componentId === entry.componentId &&
          launch.generation > entry.boundGeneration &&
          !launch.exited
      )
      const relaunched = relaunch
        ? after.records.find((record) => record.id === relaunch.processRecordId)
        : undefined
      if (!relaunched) {
        throw devError('invalid_state', 'the relaunched process is not yet in the proven inventory')
      }
      return relaunched
    },

    'dev.resources.foreignStopPlan': (command) => {
      const body = devOperationDecoders['dev.resources.foreignStopPlan'].request(command.body)
      if (!input.foreignStop) {
        throw devError(
          'capability_unavailable',
          'machine-wide process inventory is not available on this runtime node'
        )
      }
      return input.foreignStop.plan(command, body)
    },

    'dev.resources.foreignStopCommit': async (command) => {
      const body = devOperationDecoders['dev.resources.foreignStopCommit'].request(command.body)
      if (!input.foreignStop) {
        throw devError(
          'capability_unavailable',
          'machine-wide process inventory is not available on this runtime node'
        )
      }
      return input.foreignStop.commit(command, body)
    },

    'dev.resources.worktreeStorage': (command) => {
      const body = devOperationDecoders['dev.resources.worktreeStorage'].request(command.body)
      const records = input.worktreeStorage?.list(body.worktreeId as string | undefined) ?? []
      const { slice, nextCursor } = paginate(
        records,
        body.cursor as string | undefined,
        body.limit as number | undefined
      )
      return page(slice, nextCursor)
    },

    // Machine-wide janitor: the read-only scan/measure pair, then the
    // explicit plan/commit cleanup under the janitor capability. Absent
    // authority fails closed; the commit binds the single-use plan through
    // the envelope resource `{kind:'janitor_plan', id: planId, generation}`.
    'dev.resources.janitorScan': (command) => {
      const body = devOperationDecoders['dev.resources.janitorScan'].request(command.body)
      if (!input.janitor) {
        throw devError('capability_unavailable', JANITOR_UNAVAILABLE)
      }
      return input.janitor.scan(body.phase as 'all' | 'junk' | 'repositories' | 'stop' | undefined)
    },

    'dev.resources.janitorMeasure': (command) => {
      const body = devOperationDecoders['dev.resources.janitorMeasure'].request(command.body)
      if (!input.janitor) {
        throw devError('capability_unavailable', JANITOR_UNAVAILABLE)
      }
      return input.janitor.measure(body.ids as readonly string[])
    },

    'dev.resources.janitorPlan': (command) => {
      const body = devOperationDecoders['dev.resources.janitorPlan'].request(command.body)
      if (!input.janitor) {
        throw devError('capability_unavailable', JANITOR_UNAVAILABLE)
      }
      return input.janitor.plan({
        itemIds: body.itemIds as readonly string[],
        expectedGeneration: body.expectedGeneration as number,
        ...(body.quickClean === true ? { quickClean: true } : {}),
      })
    },

    'dev.resources.janitorCommit': (command) => {
      const body = devOperationDecoders['dev.resources.janitorCommit'].request(command.body)
      if (!input.janitor) {
        throw devError('capability_unavailable', JANITOR_UNAVAILABLE)
      }
      if (command.resource === undefined) {
        throw devError('identity_mismatch', 'operation requires a janitor plan resource binding')
      }
      return input.janitor.commit(
        { planId: body.planId as string, planDigest: body.planDigest as string },
        command.resource
      )
    },

    'dev.resources.preferences': (command) => {
      devOperationDecoders['dev.resources.preferences'].request(command.body)
      return preferenceStore().current()
    },

    'dev.resources.preferencesUpdate': (command) => {
      const body = devOperationDecoders['dev.resources.preferencesUpdate'].request(command.body)
      if (!input.preferences) {
        throw devError(
          'capability_unavailable',
          'resource settings cannot be stored on this runtime node'
        )
      }
      return input.preferences.update(
        body.expectedVersion as number,
        body.preferences as ResourcePreferencesInput
      )
    },
  }

  function preferenceStore(): ResourcePreferenceStore {
    return input.preferences ?? defaultPreferences
  }

  function liveStopPlan(planId: string): StopPlanEntry {
    const entry = stopPlans.get(planId)
    if (!entry || entry.expiresAt <= now()) {
      stopPlans.delete(planId)
      throw devError('plan_stale', 'the plan is unknown, expired, or already consumed')
    }
    return entry
  }

  function mapResourceError(error: unknown): unknown {
    if (error instanceof Error && !(error as { code?: unknown }).code) {
      return devError('invalid_state', error.message)
    }
    return error
  }

  function ownedPids(): ReadonlySet<number> {
    return new Set(
      inventory()
        .records.filter((record) => record.state === 'running' || record.state === 'stopping')
        .map((record) => record.pid)
    )
  }

  let registeredCommands = 0
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        throw mapResourceError(error)
      }
    })
    registeredCommands += 1
  }
  return {
    commands: Object.keys(handlers) as DevOperation[],
    registeredCommands,
    metrics,
    ownedPids,
  }
}

import { createHash } from 'node:crypto'
import { clearTimeout, setTimeout } from 'node:timers'

import {
  PEER_PLACEMENT_MAX_PRESSURE as MAX_PRESSURE,
  PEER_PLACEMENT_MAX_TARGETS as MAX_TARGETS,
  PEER_PLACEMENT_MAX_QUEUE as MAX_QUEUE,
  PEER_PLACEMENT_PREPARING_WEIGHT as PREPARING_WEIGHT,
} from '../../../../../../packages/types/src/peer-dev'

const PROBE_TIMEOUT_MS = 3000
const FRESH_MS = 10_000
const FAMILY = 'adea'
const CONTRACT_VERSION = '1.0.0'

const modes = ['local', 'worktree', 'sandbox'] as const
const preferences = ['prefer', 'normal', 'less', 'manual-only'] as const
type Mode = (typeof modes)[number]
type Target = Readonly<{
  machineId: string
  worktreeId: string
  preference: (typeof preferences)[number]
}>

type Plan = Readonly<{
  referenceMachineId: string
  mode: Mode
  targets: readonly Target[]
  harness?: string
  platform?: string
  arch?: string
  chosenMachineId?: string
}>

const record = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const id = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= max
const integer = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
const token = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
const allowed = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
const modesOf = (value: unknown): value is Mode => modes.some((mode) => mode === value)
const prefOf = (value: unknown): value is Target['preference'] =>
  preferences.some((preference) => preference === value)

export function parsePlacementPlan(value: unknown): Plan | undefined {
  const plan = record(value)
  if (
    !plan ||
    !allowed(plan, [
      'referenceMachineId',
      'mode',
      'targets',
      'harness',
      'platform',
      'arch',
      'chosenMachineId',
    ])
  )
    return undefined
  const { referenceMachineId, mode, targets, harness, platform, arch, chosenMachineId } = plan
  if (
    !id(referenceMachineId, 64) ||
    !modesOf(mode) ||
    !Array.isArray(targets) ||
    targets.length < 1 ||
    targets.length > MAX_TARGETS ||
    (harness !== undefined && !token(harness)) ||
    (platform !== undefined && !token(platform)) ||
    (arch !== undefined && !token(arch)) ||
    (chosenMachineId !== undefined && !id(chosenMachineId, 64))
  )
    return undefined

  const byMachine = new Map<string, Target>()
  for (const entry of targets) {
    const target = record(entry)
    if (!target || !allowed(target, ['machineId', 'worktreeId', 'preference'])) return undefined
    const { machineId, worktreeId, preference } = target
    if (
      !id(machineId, 64) ||
      !id(worktreeId, 256) ||
      !prefOf(preference) ||
      byMachine.has(machineId)
    )
      return undefined
    byMachine.set(machineId, { machineId, worktreeId, preference })
  }
  if (!byMachine.has(referenceMachineId) || (chosenMachineId && !byMachine.has(chosenMachineId)))
    return undefined
  return {
    referenceMachineId,
    mode,
    targets: [...byMachine.values()],
    ...(harness ? { harness } : {}),
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(chosenMachineId ? { chosenMachineId } : {}),
  }
}

/** `askedAt` dates the answer: the machine's own clock may be minutes away from this one's. */
function parseObservation(value: unknown, target: Target, askedAt: number) {
  const source = record(value)
  const checkout = record(source?.checkout)
  const pressure = record(source?.pressure)
  const activity = record(source?.activity)
  if (
    !source ||
    !checkout ||
    checkout.id !== target.worktreeId ||
    !integer(checkout.generation, Number.MAX_SAFE_INTEGER) ||
    checkout.generation === 0 ||
    typeof checkout.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(checkout.fingerprint) ||
    typeof source.observedAt !== 'string' ||
    !Number.isFinite(Date.parse(source.observedAt)) ||
    !token(source.platform) ||
    !token(source.arch) ||
    !Array.isArray(source.modes) ||
    source.modes.length > 3 ||
    !source.modes.every(modesOf) ||
    !Array.isArray(source.readyHarnesses) ||
    source.readyHarnesses.length > 64 ||
    !source.readyHarnesses.every(token) ||
    !integer(activity?.active, 100_000) ||
    !integer(activity?.preparing, 100_000)
  )
    return undefined
  const load =
    integer(pressure?.cpu, 1000) && integer(pressure?.memory, 1000) && integer(pressure?.disk, 1000)
      ? Math.max(pressure.cpu, pressure.memory, pressure.disk)
      : undefined
  return {
    fingerprint: checkout.fingerprint,
    generation: checkout.generation,
    observedAt: askedAt,
    platform: source.platform,
    arch: source.arch,
    modes: source.modes as Mode[],
    harnesses: source.readyHarnesses as string[],
    load,
    queue: activity.active + activity.preparing * PREPARING_WEIGHT,
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const opaque = (prefix: string, value: string) =>
  `${prefix}_0${hash(value).slice(0, 25).toUpperCase()}`
const digest = (value: string) => `sha256:${hash(value)}`

const weights = {
  explicitConnection: 1_000_000,
  preferredFamily: 0,
  preferredDeployment: 0,
  locality: 1,
  health: 0,
  load: 2,
  queue: 80,
  entitlement: 0,
  cost: 0,
}
const policyId = 'adea-direct-session-placement'
const policy = {
  policyId,
  version: 1,
  digest: digest(JSON.stringify({ weights, MAX_PRESSURE, MAX_QUEUE, FRESH_MS, PREPARING_WEIGHT })),
}
const priority = { prefer: 100, normal: 50, less: 0, 'manual-only': 0 }

type Observation = NonNullable<ReturnType<typeof parseObservation>>
type Exclusion =
  | 'manual_only'
  | 'unavailable'
  | 'grant_required'
  | 'busy'
  | 'reference_unavailable'
  | 'different_checkout'
  | 'checkout_not_equivalent'
  | 'checkout_changed'
  | 'stale'
  | 'mode_unavailable'
  | 'harness_unavailable'
  | 'platform_mismatch'
  | 'capacity_unknown'
  | 'capacity_exhausted'

type Probe =
  | { observation: Observation; reason?: never }
  | { observation?: never; reason: Exclusion }
type Candidate = { target: Target; probe: Probe }

function eligibleFor(
  plan: Plan,
  probe: Probe,
  reference: Observation | undefined,
  now: number
): Exclusion | undefined {
  if (probe.reason) return probe.reason
  const item = probe.observation
  if (now - item.observedAt > FRESH_MS) return 'stale'
  if (!reference) return 'reference_unavailable'
  if (item.fingerprint !== reference.fingerprint) return 'different_checkout'
  if ((plan.platform && plan.platform !== item.platform) || (plan.arch && plan.arch !== item.arch))
    return 'platform_mismatch'
  if (!item.modes.includes(plan.mode)) return 'mode_unavailable'
  if (plan.harness && (plan.mode === 'sandbox' || !item.harnesses.includes(plan.harness)))
    return 'harness_unavailable'
  if (item.load === undefined) return 'capacity_unknown'
  if (item.load >= MAX_PRESSURE || item.queue + PREPARING_WEIGHT > MAX_QUEUE)
    return 'capacity_exhausted'
}

function needsManualChoice(plan: Plan, target: Target): boolean {
  return target.preference === 'manual-only' && target.machineId !== plan.chosenMachineId
}

async function probeTarget(
  plan: Plan,
  target: Target,
  observe: (target: Target) => Promise<unknown>,
  clock: () => number
): Promise<Candidate> {
  if (needsManualChoice(plan, target) && target.machineId !== plan.referenceMachineId)
    return { target, probe: { reason: 'manual_only' } }
  let cancel: (() => void) | undefined
  try {
    const deadline = new Promise<undefined>((resolve) => {
      const timer = setTimeout(resolve, PROBE_TIMEOUT_MS)
      cancel = () => clearTimeout(timer)
    })
    const askedAt = clock()
    const value = await Promise.race([observe(target), deadline])
    const observation = parseObservation(value, target, askedAt)
    return { target, probe: observation ? { observation } : { reason: 'unavailable' } }
  } catch (error) {
    switch (record(error)?.code) {
      case 'permission_denied':
        return { target, probe: { reason: 'grant_required' } }
      case 'limit_exceeded':
        return { target, probe: { reason: 'busy' } }
      case 'incompatible':
        return { target, probe: { reason: 'checkout_not_equivalent' } }
      case 'plan_stale':
        return { target, probe: { reason: 'checkout_changed' } }
      default:
        return { target, probe: { reason: 'unavailable' } }
    }
  } finally {
    cancel?.()
  }
}

export async function planDirectPlacement(
  plan: Plan,
  observe: (target: Target) => Promise<unknown>,
  clock: () => number = Date.now
) {
  const gathered = await Promise.all(
    plan.targets.map((target) => probeTarget(plan, target, observe, clock))
  )
  const now = clock()
  const evaluatedAt = new Date(now).toISOString()
  const basis = gathered.find(({ target }) => target.machineId === plan.referenceMachineId)?.probe
    .observation
  const reference = basis && now - basis.observedAt <= FRESH_MS ? basis : undefined
  const executionPlanId = opaque(
    'pln',
    JSON.stringify({
      ...plan,
      targets: plan.targets.toSorted((a, b) => a.machineId.localeCompare(b.machineId)),
      fingerprint: reference?.fingerprint,
    })
  )
  const shortlisted: { target: Target; observation: Observation; runtimeConnectionId: string }[] =
    []
  const excluded: { machineId: string; reason: string }[] = []
  for (const { target, probe } of gathered) {
    const reason = needsManualChoice(plan, target)
      ? 'manual_only'
      : eligibleFor(plan, probe, reference, now)
    if (!reason && probe.observation) {
      shortlisted.push({
        target,
        observation: probe.observation,
        runtimeConnectionId: opaque('rtc', target.machineId),
      })
    } else {
      excluded.push({ machineId: target.machineId, reason: reason ?? 'unavailable' })
    }
  }

  // Loaded with the first plan: building its schemas is a tenth of the desktop shell's start.
  const { evaluateRuntimeEligibility, routeRuntimeConnections } =
    await import('@adea-ai/runtime-sdk')
  const decision = routeRuntimeConnections({
    routingVersion: 1,
    executionPlanId,
    evaluatedAt,
    policy: { ...policy, weights },
    ...(plan.chosenMachineId
      ? { preference: { runtimeConnectionId: opaque('rtc', plan.chosenMachineId) } }
      : {}),
    candidates: shortlisted.map(({ target, observation, runtimeConnectionId }) => {
      const observedAt = new Date(observation.observedAt).toISOString()
      const capability = { name: 'session.create', support: 'supported' }
      const eligibility = evaluateRuntimeEligibility({
        eligibilityVersion: 1,
        evaluatedAt,
        executionPlan: {
          executionPlanId,
          contentDigest: digest(JSON.stringify([observation.fingerprint, plan.mode, plan.harness])),
          runtimeRequirements: [{ capability: capability.name, necessity: 'required' }],
        },
        candidate: {
          family: FAMILY,
          nodeStatus: 'online',
          // This projection exists for the SDK call only. These IDs and protocol versions
          // describe the Adea placement adapter and its pinned Direct pairing.
          connection: {
            runtimeConnectionId,
            runtimeNodeRefId: opaque('rnr', target.machineId),
            runtimeDefinitionId: opaque('rtd', FAMILY),
            identityDigest: digest(target.machineId),
            connectionType: 'external_local',
            location: 'local_device',
            adapterVersion: CONTRACT_VERSION,
            driverVersion: CONTRACT_VERSION,
            harnessVersion: '0.0.0',
            status: 'connected',
            health: 'healthy',
            capabilities: [capability],
            compatibilityState: 'compatible',
            availabilityState: 'healthy',
            capabilitySnapshotVersion: 1,
            capabilitySnapshotObservedAt: observedAt,
            capabilitySnapshotExpiresAt: new Date(observation.observedAt + FRESH_MS).toISOString(),
            capabilityVerification: 'verified',
            limitations: [],
            lastDiscoveredAt: observedAt,
            lastHeartbeatAt: observedAt,
            lastHealthCheckAt: observedAt,
            version: 1,
            createdAt: observedAt,
            updatedAt: observedAt,
          },
        },
        policy: {
          snapshot: policy,
          allowedFamilies: [FAMILY],
          allowedLocations: ['local_device'],
          deniedRuntimeConnectionIds: [],
          requireVerifiedCapabilities: true,
          security: { status: 'allowed' },
        },
        localProjectGrant: { required: true, status: 'granted' },
        entitlement: { status: 'allowed', class: 'paired-direct' },
      })
      return {
        runtimeConnectionId,
        family: FAMILY,
        deployment: 'local',
        eligibility,
        signals: {
          locality: priority[target.preference],
          health: 100,
          loadPermille: observation.load ?? 1000,
          queueDepth: observation.queue,
          entitlementPriority: 0,
          costClass: 'unknown',
        },
      }
    }),
  })
  const byConnection = new Map(shortlisted.map((entry) => [entry.runtimeConnectionId, entry]))
  const ranked = decision.ranked.map(({ runtimeConnectionId, score, reasons }) => {
    const { target, observation } = byConnection.get(runtimeConnectionId)!
    return {
      machineId: target.machineId,
      worktreeId: target.worktreeId,
      generation: observation.generation,
      score,
      reasons: reasons.map(({ code }) => (code === 'LOCALITY' ? 'PREFERENCE' : code)),
    }
  })
  for (const entry of decision.excluded) {
    const rejected = byConnection.get(entry.runtimeConnectionId)!
    excluded.push({
      machineId: rejected.target.machineId,
      reason: entry.eligibilityReasons.join(','),
    })
  }
  const first = ranked[0]
  const selected =
    first && (!plan.chosenMachineId || first.machineId === plan.chosenMachineId) ? first : undefined
  return {
    visible: {
      evaluatedAt,
      decisionDigest: decision.audit.decisionDigest,
      ...(selected ? { selected } : {}),
      ranked,
      excluded: excluded.toSorted((a, b) => a.machineId.localeCompare(b.machineId)),
    },
    proof:
      selected && reference
        ? {
            machineId: selected.machineId,
            worktreeId: selected.worktreeId,
            generation: selected.generation,
            fingerprint: reference.fingerprint,
            mode: plan.mode,
            ...(plan.harness ? { harness: plan.harness } : {}),
            ...(plan.platform ? { platform: plan.platform } : {}),
            ...(plan.arch ? { arch: plan.arch } : {}),
          }
        : undefined,
  }
}

export type PlacementProof = NonNullable<Awaited<ReturnType<typeof planDirectPlacement>>['proof']>

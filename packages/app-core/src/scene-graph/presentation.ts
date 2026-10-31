import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { AgentSummary, TaskLifecycleState } from '@adea-ai/types'

/**
 * The spatial presentation vocabulary (M26.04, #26). It is versioned so a renderer can refuse a
 * mapping it does not understand, and it is the only status a scene ever sees: scene code reads
 * these values, never a raw lead-turn, child-job, task or runtime state.
 */
export const SCENE_PRESENTATION_VERSION = 1 as const

export const scenePresentationStatuses = [
  'error',
  'awaiting_input',
  'working',
  'queued',
  'offline',
  'unavailable',
  'idle',
  'completed',
  'cancelled',
  'archived',
] as const

/** Ordered most urgent first; aggregation picks the earliest status any child reports. */
export type ScenePresentationStatus = (typeof scenePresentationStatuses)[number]

/** Animation intent, kept apart from domain state so an animation can change on its own. */
export type SceneAnimation = 'rest' | 'work' | 'wait' | 'alert' | 'celebrate' | 'sleep'
export type SceneIndicator = 'none' | 'spinner' | 'pulse' | 'badge' | 'dim'
export type SceneTone = 'neutral' | 'active' | 'attention' | 'danger' | 'success' | 'muted'

export type ScenePresentation = Readonly<{
  version: typeof SCENE_PRESENTATION_VERSION
  status: ScenePresentationStatus
  animation: SceneAnimation
  indicator: SceneIndicator
  tone: SceneTone
}>

const PRESENTATION: Readonly<
  Record<ScenePresentationStatus, Omit<ScenePresentation, 'version' | 'status'>>
> = {
  error: { animation: 'alert', indicator: 'badge', tone: 'danger' },
  awaiting_input: { animation: 'wait', indicator: 'pulse', tone: 'attention' },
  working: { animation: 'work', indicator: 'spinner', tone: 'active' },
  queued: { animation: 'wait', indicator: 'spinner', tone: 'neutral' },
  offline: { animation: 'sleep', indicator: 'dim', tone: 'muted' },
  unavailable: { animation: 'rest', indicator: 'badge', tone: 'muted' },
  idle: { animation: 'rest', indicator: 'none', tone: 'neutral' },
  completed: { animation: 'celebrate', indicator: 'none', tone: 'success' },
  cancelled: { animation: 'rest', indicator: 'none', tone: 'muted' },
  archived: { animation: 'rest', indicator: 'dim', tone: 'muted' },
}

export function scenePresentation(status: ScenePresentationStatus): ScenePresentation {
  return { version: SCENE_PRESENTATION_VERSION, status, ...PRESENTATION[status] }
}

const RANK: ReadonlyMap<ScenePresentationStatus, number> = new Map(
  scenePresentationStatuses.map((status, index) => [status, index])
)

/** The most urgent of the statuses, or `fallback` when there are none. */
export function mostUrgentStatus(
  statuses: Iterable<ScenePresentationStatus>,
  fallback: ScenePresentationStatus
): ScenePresentationStatus {
  let best: ScenePresentationStatus | undefined
  for (const status of statuses)
    if (best === undefined || RANK.get(status)! < RANK.get(best)!) best = status
  return best ?? fallback
}

/** Whether a status is still in motion, i.e. not a resting or terminal state. */
export function isActiveStatus(status: ScenePresentationStatus): boolean {
  return (
    status === 'working' ||
    status === 'queued' ||
    status === 'awaiting_input' ||
    status === 'offline'
  )
}

/**
 * The machine running the workspace's durable Pi agent, as last observed. `unknown` means it has
 * not been observed, which is shown as neither online nor failed.
 */
export type SceneRuntimeAvailability = 'online' | 'offline' | 'unknown'

const TERMINAL: ReadonlySet<ScenePresentationStatus> = new Set([
  'error',
  'completed',
  'cancelled',
  'archived',
])

/**
 * Work that has not ended is shown as `offline` while the runtime is offline. A runtime outage
 * never turns live work into `error`; terminal outcomes the runtime already reported stay as
 * reported.
 */
export function withRuntime(
  status: ScenePresentationStatus,
  runtime: SceneRuntimeAvailability
): ScenePresentationStatus {
  return runtime === 'offline' && !TERMINAL.has(status) ? 'offline' : status
}

/** A lead turn of the durable assistant (Octy) or of a directly addressed agent. */
export function leadTurnStatus(
  turn: Pick<ApiLeadTurnStatus, 'state' | 'availability' | 'reasonCode'>
): ScenePresentationStatus {
  switch (turn.state) {
    case 'blocked':
      // A turn waiting for the person (a funding confirmation) asks for input; every other block
      // is a readiness problem, not a failure of the turn.
      return turn.reasonCode === 'FUNDING_CONFIRMATION_REQUIRED' ? 'awaiting_input' : 'unavailable'
    case 'prepared':
    case 'dispatch_pending':
    case 'starting':
      return turn.availability === 'unavailable' ? 'unavailable' : 'queued'
    case 'running':
    case 'cancelling':
      return turn.availability === 'unavailable' ? 'unavailable' : 'working'
    case 'awaiting_input':
      return 'awaiting_input'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'timed_out':
      return 'error'
    case 'cancelled':
      return 'cancelled'
    case 'unknown':
      return 'unavailable'
  }
}

/** One child job a lead turn delegated. */
export function childJobStatus(
  child: Pick<ApiLeadTurnChild, 'state' | 'awaitingInput'>
): ScenePresentationStatus {
  switch (child.state) {
    case 'requested':
    case 'dispatched':
      return 'queued'
    case 'running':
      return child.awaitingInput ? 'awaiting_input' : 'working'
    case 'awaiting_input':
    case 'manual_intervention':
      return 'awaiting_input'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'error'
    case 'cancelled':
      return 'cancelled'
  }
}

export function taskStatus(state: TaskLifecycleState): ScenePresentationStatus {
  switch (state) {
    case 'created':
      return 'idle'
    case 'queued':
      return 'queued'
    case 'in_progress':
      return 'working'
    case 'in_review':
      return 'awaiting_input'
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'archived':
      return 'archived'
  }
}

/**
 * A durable agent's own resting status: archived, misconfigured or with an unusable profile pin.
 * `undefined` means the agent is usable and takes its status from its activity.
 */
export function agentRestingStatus(
  agent: Pick<AgentSummary, 'lifecycleState'> & { profile: Pick<AgentSummary['profile'], 'state'> }
): ScenePresentationStatus | undefined {
  if (agent.lifecycleState === 'archived') return 'archived'
  if (agent.lifecycleState === 'configuration_error') return 'error'
  if (agent.profile.state !== 'available' && agent.profile.state !== 'deprecated')
    return 'unavailable'
  return undefined
}

export type CoalescedPresentation = Readonly<{
  status: ScenePresentationStatus
  /** When the shown status was first shown, in epoch milliseconds. */
  since: number
}>

/**
 * Coalesces rapid progress (a turn flapping between `queued` and `working`): a change to a less
 * urgent status is held until the shown one has been visible for `minimumDwellMs`. A more urgent
 * status, and any terminal one, is shown at once. A clean load has no previous value and shows the
 * current status directly, so replay and current-state resync converge on the same presentation.
 */
export function coalescePresentation(
  previous: CoalescedPresentation | undefined,
  next: ScenePresentationStatus,
  now: number,
  minimumDwellMs = 750
): CoalescedPresentation {
  if (!previous || previous.status === next) return previous ?? { status: next, since: now }
  const moreUrgent = RANK.get(next)! < RANK.get(previous.status)!
  if (moreUrgent || TERMINAL.has(next) || now - previous.since >= minimumDwellMs)
    return { status: next, since: now }
  return previous
}

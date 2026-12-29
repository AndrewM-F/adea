import type {
  AgentHqApiClient,
  ApiLeadTurnChild,
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenResponse,
} from '@adea-ai/api-client'

/**
 * Lead and job cancellation are separate controls (#1177). Stopping the lead is the lead turn's own
 * control. Each child job of the turn has its own cancel, which the control plane attributes to
 * this command; the lead and every sibling keep running. A job that cannot be cancelled from here
 * (it ended, or a stop is already asked) offers no control at all. Descendants have no cancel
 * contract of their own, so nothing offers one.
 */
export type LeadChildJobsPort = Pick<
  AgentHqApiClient,
  'getLeadTurnChildren' | 'cancelLeadTurnChild'
>

export type LeadChildJobRow = Readonly<{
  delegationId: string
  /** What tells it from the turn's other jobs. */
  name: string
  state: ApiLeadTurnChild['state']
  /** The child's own session, for Dev to open; absent until the child has one. */
  runtimeSessionId?: string
  /** Present only while the job can be cancelled from here. */
  cancel: Readonly<{ available: true }> | Readonly<{ available: false; reason: string }>
}>

const TERMINAL: ReadonlySet<ApiLeadTurnChild['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
])

/** A job by its title. Every job of an engine without roles has the same one, so a role alone can't
 * tell two jobs apart. */
export function leadChildName(child: Pick<ApiLeadTurnChild, 'role' | 'title'>): string {
  return child.title?.trim() || child.role
}

export function leadChildStateLabel(state: ApiLeadTurnChild['state']): string {
  return state.replaceAll('_', ' ')
}

/** One row per observed child. A job already asked to stop never offers a second request. */
export function leadChildJobRows(
  children: readonly ApiLeadTurnChild[],
  pending: ReadonlySet<string>
): readonly LeadChildJobRow[] {
  return children.map((child) => {
    const reason = TERMINAL.has(child.state)
      ? `This job is ${leadChildStateLabel(child.state)}; there is nothing to cancel.`
      : child.stopRequested
        ? 'Cancellation is already requested. It stays pending until the runtime confirms it.'
        : pending.has(child.delegationId)
          ? 'A cancellation request for this job is in flight.'
          : undefined
    return {
      delegationId: child.delegationId,
      name: leadChildName(child),
      state: child.state,
      ...(child.runtimeSessionId ? { runtimeSessionId: child.runtimeSessionId } : {}),
      cancel: reason === undefined ? { available: true } : { available: false, reason },
    }
  })
}

export type LeadChildJobsRead =
  | Readonly<{
      availability: 'available'
      children: readonly ApiLeadTurnChild[]
      totalChildren: number
      complete: boolean
    }>
  | Readonly<{ availability: 'unavailable'; message: string }>

/** Why a turn not yet running lists no jobs: an explanation, never a failure. */
export const LEAD_CHILD_JOBS_NOT_STARTED = 'Child jobs appear once the lead turn is running.'

/** The first page of children as reported by the control plane; the rest is counted, not hidden. */
export function leadChildJobsRead(response: ApiLeadTurnChildrenResponse): LeadChildJobsRead {
  const observed = response.childObservations
  if (observed.availability === 'unavailable')
    return {
      availability: 'unavailable',
      message:
        observed.reasonCode === 'NOT_DISPATCHED'
          ? LEAD_CHILD_JOBS_NOT_STARTED
          : 'Child jobs could not be read right now. Refresh to try again.',
    }
  return {
    availability: 'available',
    children: observed.children,
    totalChildren: observed.totalChildren,
    complete: observed.complete,
  }
}

/** Says what the cancel request did. An unknown outcome is never reported as a failure to send. */
export function leadChildCancelMessage(
  name: string,
  response: ApiLeadTurnChildCancelResponse['childCancel'] | 'request_failed'
): string {
  if (response === 'request_failed' || response.availability === 'unavailable') {
    if (response !== 'request_failed' && response.reasonCode === 'NOT_DISPATCHED')
      return 'The lead turn has not started, so there is no job to cancel.'
    if (response !== 'request_failed' && response.reasonCode === 'ADMISSION_SERVICE_UNAVAILABLE')
      return 'Job cancellation is not available from this control plane.'
    return `The cancel request for ${name} may have taken effect. Refresh the jobs before asking again.`
  }
  const { child, attributed } = response
  if (attributed)
    return child.state === 'cancelled'
      ? `${name} is cancelled. The lead and its other jobs keep running.`
      : `Cancellation of ${name} is requested. It stays pending until the runtime confirms it.`
  return TERMINAL.has(child.state)
    ? `${name} had already ${child.state === 'cancelled' ? 'been cancelled' : 'ended'}.`
    : `${name} is already being cancelled by another request.`
}

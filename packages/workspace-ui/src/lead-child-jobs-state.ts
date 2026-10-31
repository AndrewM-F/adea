import type {
  AgentHqApiClient,
  ApiLeadTurnChild,
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenResponse,
} from '@adea-ai/api-client'

/**
 * Lead, job and descendant cancellation are separate controls (#1177). Stopping the lead is the
 * lead turn's own control. Each child job of the turn has its own cancel, which the control plane
 * attributes to this command; the lead and every sibling keep running. Descendants have no
 * cancel contract of their own, so their control stays unavailable and says why.
 */
export const DESCENDANT_CANCEL_UNAVAILABLE =
  'Cancelling the jobs a child started is not available: the control plane has no descendant cancel contract yet.'

export type LeadChildJobsPort = Pick<
  AgentHqApiClient,
  'getLeadTurnChildren' | 'cancelLeadTurnChild'
>

export type LeadChildJobRow = Readonly<{
  delegationId: string
  role: string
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
      role: child.role,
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

/** The first page of children as reported by the control plane; the rest is counted, not hidden. */
export function leadChildJobsRead(response: ApiLeadTurnChildrenResponse): LeadChildJobsRead {
  const observed = response.childObservations
  if (observed.availability === 'unavailable')
    return {
      availability: 'unavailable',
      message:
        observed.reasonCode === 'NOT_DISPATCHED'
          ? 'Child jobs appear once the lead turn is running.'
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
  role: string,
  response: ApiLeadTurnChildCancelResponse['childCancel'] | 'request_failed'
): string {
  if (response === 'request_failed' || response.availability === 'unavailable') {
    if (response !== 'request_failed' && response.reasonCode === 'NOT_DISPATCHED')
      return 'The lead turn has not started, so there is no job to cancel.'
    if (response !== 'request_failed' && response.reasonCode === 'ADMISSION_SERVICE_UNAVAILABLE')
      return 'Job cancellation is not available from this control plane.'
    return `The cancel request for ${role} may have taken effect. Refresh the jobs before asking again.`
  }
  const { child, attributed } = response
  if (attributed)
    return child.state === 'cancelled'
      ? `${role} is cancelled. The lead and its other jobs keep running.`
      : `Cancellation of ${role} is requested. It stays pending until the runtime confirms it.`
  return TERMINAL.has(child.state)
    ? `${role} had already ${child.state === 'cancelled' ? 'been cancelled' : 'ended'}.`
    : `${role} is already being cancelled by another request.`
}

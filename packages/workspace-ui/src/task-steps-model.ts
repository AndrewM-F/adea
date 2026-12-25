import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

/**
 * A task's steps: the checklist its detail shows, oldest first. The agent's own plan is the
 * checklist when it keeps one (the newest `plan.observed` of the task's turn); without one, each
 * child job the lead started is a step, named by what Octy asked it to do. Pure.
 */
export type TaskStepStatus = 'done' | 'current' | 'waiting' | 'upcoming' | 'failed'

export type TaskStep = Readonly<{
  id: string
  title: string
  detail?: string
  status: TaskStepStatus
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function planStatus(status: unknown): TaskStepStatus {
  switch (status) {
    case 'completed':
      return 'done'
    case 'in_progress':
      return 'current'
    case 'failed':
    case 'cancelled':
      return 'failed'
    default:
      return 'upcoming'
  }
}

/** The newest plan the turn reported, as steps; undefined when it reported none. */
export function planSteps(events: readonly RuntimeEvent[]): readonly TaskStep[] | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.kind !== 'plan.observed' || !isRecord(event.payload)) continue
    const items = event.payload.items
    if (!Array.isArray(items) || items.length === 0) continue
    return items.filter(isRecord).map((item, position) => ({
      id: typeof item.id === 'string' ? item.id : `step-${position}`,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Step',
      ...(typeof item.description === 'string' && item.description.trim()
        ? { detail: item.description.trim() }
        : {}),
      status: planStatus(item.status),
    }))
  }
  return undefined
}

export type TaskStepChild = Readonly<{
  delegationId: string
  role: string
  state: string
  /** What Octy asked the child to do, when its handoff has been read. */
  handoff?: string
}>

function childStatus(state: string): TaskStepStatus {
  if (state === 'completed') return 'done'
  if (state === 'failed' || state === 'cancelled') return 'failed'
  if (state === 'awaiting_input') return 'waiting'
  return 'current'
}

/** One step per child job, oldest first, when the agent kept no plan. */
export function childSteps(children: readonly TaskStepChild[]): readonly TaskStep[] {
  return children.map((child) => ({
    id: child.delegationId,
    title: child.handoff ?? child.role,
    ...(child.handoff ? { detail: child.role } : {}),
    status: childStatus(child.state),
  }))
}

/** The step added when no step is under way: its title already says what the others are marked with. */
export const WAITING_ON_YOU_STEP = 'waiting-on-you'

/**
 * The task's checklist. A question or approval waiting on the person marks the step that is under
 * way as waiting on them (or adds one, when no step is under way), so the step the person is
 * needed for is the one that says so.
 */
export function taskSteps(
  input: Readonly<{
    events: readonly RuntimeEvent[]
    children: readonly TaskStepChild[]
    waitingOnYou: boolean
  }>
): readonly TaskStep[] {
  const steps = [...(planSteps(input.events) ?? childSteps(input.children))]
  if (!input.waitingOnYou) return steps
  const current = steps.findIndex((step) => step.status === 'current')
  if (current >= 0) {
    steps[current] = { ...steps[current]!, status: 'waiting' }
    return steps
  }
  if (!steps.some((step) => step.status === 'waiting'))
    steps.push({ id: WAITING_ON_YOU_STEP, title: 'Waiting on you', status: 'waiting' })
  return steps
}

export type TaskStepWindow = Readonly<{
  /** Finished steps folded behind "N earlier steps". */
  earlier: readonly TaskStep[]
  /** The steps shown: from the last finished one before the step under way, to the end. */
  shown: readonly TaskStep[]
}>

/**
 * Folds the finished steps before the step under way, keeping the last one in view for context.
 * A checklist with nothing under way shows its last finished step and what follows.
 */
export function foldTaskSteps(steps: readonly TaskStep[]): TaskStepWindow {
  const active = steps.findIndex((step) => step.status !== 'done')
  const firstShown = Math.max(0, (active === -1 ? steps.length : active) - 1)
  return { earlier: steps.slice(0, firstShown), shown: steps.slice(firstShown) }
}

/** `1 earlier step`, `8 earlier steps`. */
export function earlierStepsLabel(count: number): string {
  return `${count} earlier ${count === 1 ? 'step' : 'steps'}`
}

/** Whether the turn asked the person something it has not had an answer to yet. */
export function questionWaiting(events: readonly RuntimeEvent[]): boolean {
  const open = new Set<string>()
  for (const event of events) {
    if (!isRecord(event.payload) || typeof event.payload.requestId !== 'string') continue
    if (event.kind === 'question.requested') open.add(event.payload.requestId)
    else if (event.kind === 'question.resolved' || event.kind === 'question.expired')
      open.delete(event.payload.requestId)
  }
  return open.size > 0
}

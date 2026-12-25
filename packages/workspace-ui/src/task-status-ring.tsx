import { cn } from '@adea-ai/ui/lib/utils'
import { Match, Switch } from 'solid-js'

import type { TaskOverviewStatus } from './task-overview-model'
import type { TaskStepStatus } from './task-steps-model'

/**
 * The ring a task or step leads with: one shape per status, so the list reads by shape before any
 * word does. Working turns slowly (still for reduced motion); Needs input and Ready for review are
 * open rings in their colour; On hold and upcoming steps are dotted; a resolved task or finished
 * step is a filled check. Decorative: the status word beside it is what assistive tech reads.
 */
export type TaskRingKind = TaskOverviewStatus | TaskStepStatus

const TONE: Readonly<Record<TaskRingKind, string>> = {
  needs_input: 'text-warning',
  waiting: 'text-warning',
  ready_for_review: 'text-success',
  working: 'text-info',
  current: 'text-info',
  on_hold: 'text-muted-foreground',
  upcoming: 'text-muted-foreground',
  resolved: 'text-muted-foreground',
  done: 'text-muted-foreground',
  failed: 'text-destructive',
}

/** The words each status is drawn with, for a row's own text colour. */
export const TASK_STATUS_TEXT: Readonly<Record<TaskOverviewStatus, string>> = {
  needs_input: 'text-warning',
  ready_for_review: 'text-success',
  working: 'text-info',
  on_hold: 'text-muted-foreground',
  resolved: 'text-muted-foreground',
}

export function TaskStatusRing(props: { kind: TaskRingKind; size?: 'sm' | 'md'; class?: string }) {
  const size = () => (props.size === 'sm' ? 'size-4' : 'size-5')
  const turning = () => props.kind === 'working' || props.kind === 'current'
  return (
    <svg
      viewBox="0 0 20 20"
      aria-hidden="true"
      data-task-ring={props.kind}
      // The whole ring turns, not a shape inside it: the compositor can turn an element's box, while
      // a shape inside an svg restyles and repaints on the main thread every frame.
      class={cn(
        'shrink-0',
        size(),
        TONE[props.kind],
        turning() && 'workspace-task-ring__spin',
        props.class
      )}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
    >
      <Switch>
        <Match when={props.kind === 'resolved' || props.kind === 'done'}>
          <circle cx="10" cy="10" r="8" fill="currentColor" stroke="none" opacity="0.35" />
          <path d="M6.5 10.2 8.9 12.5 13.5 7.7" stroke="var(--foreground)" stroke-width="1.8" />
        </Match>
        <Match when={props.kind === 'failed'}>
          <circle cx="10" cy="10" r="8" />
          <path d="M7.5 7.5 12.5 12.5M12.5 7.5 7.5 12.5" stroke-width="1.8" />
        </Match>
        <Match when={turning()}>
          <circle cx="10" cy="10" r="8" stroke-dasharray="0.5 3.6" opacity="0.6" />
          <path d="M10 2a8 8 0 0 0-7.6 5.5" />
        </Match>
        <Match when={props.kind === 'on_hold' || props.kind === 'upcoming'}>
          <circle cx="10" cy="10" r="8" stroke-dasharray="0.5 3.6" />
        </Match>
        <Match when={true}>
          {/* Needs input, waiting, Ready for review: an open ring, its gap at the top left. */}
          <circle
            cx="10"
            cy="10"
            r="8"
            stroke-dasharray="40 50.3"
            stroke-dashoffset="-6"
            transform="rotate(-90 10 10)"
          />
        </Match>
      </Switch>
    </svg>
  )
}

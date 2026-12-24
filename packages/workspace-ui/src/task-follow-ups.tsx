import type { TaskFollowUp, TaskFollowUpCommand } from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { X } from '@lucide/solid'
import { createMemo, For, Show } from 'solid-js'

import { followUpLateCopy, followUpWhen } from './task-overview-model'
import type { TaskRunNote } from './task-run-notes'
import { TaskStatusRing } from './task-status-ring'

/** The person's own follow-ups, from the task's menu: when to check back, in plain words. */
export const FOLLOW_UP_PRESETS: readonly Readonly<{ label: string; at: (now: Date) => Date }>[] = [
  { label: 'Check back in 1 hour', at: (now) => new Date(now.getTime() + 60 * 60 * 1000) },
  {
    label: 'Check back tomorrow morning',
    at: (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9),
  },
  {
    label: 'Check back in 3 days',
    at: (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 3, 9),
  },
]

/** The schedule command one of the presets sends. */
export function followUpPresetCommand(
  preset: (typeof FOLLOW_UP_PRESETS)[number],
  now: Date
): TaskFollowUpCommand {
  return {
    op: 'schedule',
    title: 'Check back on this task',
    dueAt: preset.at(now).toISOString(),
    author: 'person',
  }
}

/**
 * A task's follow-ups, as the steps that come after the work so far: each waiting check on a dotted
 * ring with when it is due (and an X to drop it), each fired one done. Cancelled ones are left out.
 */
export function TaskFollowUps(props: {
  followUps: readonly TaskFollowUp[] | undefined
  now: number
  /** Why a check past its time has not started, when this machine knows. */
  note?: TaskRunNote
  onCancel?: (followUp: TaskFollowUp) => void
}) {
  const shown = createMemo(() =>
    (props.followUps ?? [])
      .filter((entry) => entry.state !== 'cancelled')
      .toSorted((a, b) => a.dueAt.localeCompare(b.dueAt))
  )
  const detail = (entry: TaskFollowUp) => {
    const late = followUpLateCopy(entry, props.now)
    const fired = entry.state === 'fired'
    return [
      fired
        ? `Checked ${followUpWhen(entry.firedAt ?? entry.dueAt, props.now)}`
        : `Due ${followUpWhen(entry.dueAt, props.now)}`,
      ...(late ? [late] : []),
      ...(entry.author === 'agent' ? ['set by the agent'] : []),
      ...(late && !fired && props.note?.tone === 'blocked' ? [props.note.text] : []),
    ].join(' · ')
  }
  return (
    <Show when={shown().length > 0}>
      <section
        aria-label="Follow-ups"
        class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
        data-task-follow-ups=""
      >
        <h4 class="m-0 text-sm text-muted-foreground">Follow-ups</h4>
        <ol class="m-0 flex list-none flex-col p-0">
          <For each={shown()} keyed={(entry) => entry.id}>
            {(entry) => (
              <li
                class="relative flex items-start gap-3 pb-3 last:pb-0"
                data-task-follow-up={entry().state}
              >
                <span
                  aria-hidden="true"
                  class="absolute start-2.25 top-6 bottom-0 w-px bg-border [li:last-child>&]:hidden"
                />
                <span class="relative mt-0.5 flex rounded-full bg-card">
                  <TaskStatusRing kind={entry().state === 'fired' ? 'done' : 'upcoming'} />
                </span>
                <div class="flex min-w-0 flex-1 flex-col">
                  <span
                    class={
                      entry().state === 'fired'
                        ? 'truncate text-sm text-muted-foreground'
                        : 'truncate text-sm font-medium text-foreground'
                    }
                    title={entry().title}
                  >
                    {entry().title}
                  </span>
                  {/* The reason may take a second line; the title above stays on one. */}
                  <span
                    class="line-clamp-2 text-xs break-words text-muted-foreground"
                    data-task-follow-up-detail=""
                  >
                    {detail(entry())}
                  </span>
                </div>
                <Show when={entry().state === 'scheduled' && props.onCancel}>
                  {(cancel) => (
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip="Cancel follow-up"
                      aria-label={`Cancel follow-up: ${entry().title}`}
                      onClick={() => cancel()(entry())}
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  )
}

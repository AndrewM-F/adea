import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { ChevronDown, ChevronRight } from '@lucide/solid'
import { cn } from '@adea-ai/ui/lib/utils'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'

import {
  compactAge,
  TASK_OVERVIEW_STATUS_LABELS,
  type TaskOverviewGroups,
  type TaskOverviewItem,
} from './task-overview-model'
import { taskReopenTarget } from './task-reopen'
import { TASK_STATUS_TEXT, TaskStatusRing } from './task-status-ring'

/** How many of a group's rows are mounted at first, and added each time its end comes near. */
const TASK_GROUP_PAGE = 40

/** What a row's menu offers: Mark as done on an open task, Reopen on a resolved one (adea#444). */
export type TaskRowActions = Readonly<{
  complete?: (item: TaskOverviewItem) => unknown
  reopen?: (item: TaskOverviewItem) => unknown
}>

/**
 * The Tasks list: one row per task, grouped into Important (everything not resolved, in the chosen
 * order) and Resolved (newest first, folded until opened). A row is the task's ring, its title on
 * one line with its age at the right edge, and its status word in colour with the latest word on
 * where it stands. Titles never wrap: they truncate, and the full title is the row's tooltip.
 */
export function TaskOverviewList(props: {
  groups: TaskOverviewGroups
  now: number
  selectedId?: string
  importantOpen: boolean
  resolvedOpen: boolean
  onToggleImportant: () => void
  onToggleResolved: () => void
  onOpen: (item: TaskOverviewItem) => void
  /** The row menu's actions (right-click a row); without them a row has no menu. */
  rowActions?: TaskRowActions
  /** Whose task a row is (its agent, its workspace), where the list spans more than one. */
  context?: (item: TaskOverviewItem) => string | undefined
  /** Shown in place of the groups when both are empty. */
  empty?: JSX.Element
}) {
  const nothing = () => props.groups.important.length === 0 && props.groups.resolved.length === 0
  return (
    <Show when={!nothing()} fallback={props.empty}>
      <div class="flex flex-col gap-3" data-task-overview-list="">
        <Show when={props.groups.important.length > 0}>
          <TaskOverviewGroup
            label="Important"
            items={props.groups.important}
            open={props.importantOpen}
            onToggle={props.onToggleImportant}
            now={props.now}
            selectedId={props.selectedId}
            onOpen={props.onOpen}
            rowActions={props.rowActions}
            context={props.context}
          />
        </Show>
        <Show when={props.groups.resolved.length > 0}>
          <TaskOverviewGroup
            label="Resolved"
            items={props.groups.resolved}
            open={props.resolvedOpen}
            onToggle={props.onToggleResolved}
            now={props.now}
            selectedId={props.selectedId}
            onOpen={props.onOpen}
            rowActions={props.rowActions}
            context={props.context}
          />
        </Show>
      </div>
    </Show>
  )
}

function TaskOverviewGroup(props: {
  label: string
  items: readonly TaskOverviewItem[]
  open: boolean
  onToggle: () => void
  now: number
  selectedId?: string
  onOpen: (item: TaskOverviewItem) => void
  rowActions?: TaskRowActions
  context?: (item: TaskOverviewItem) => string | undefined
}) {
  const id = () => `task-group-${props.label.toLowerCase()}`
  // Opening Tasks, or coming back to it, mounted every row of a long list at once.
  const [limit, setLimit] = createSignal(TASK_GROUP_PAGE)
  const mounted = createMemo(() =>
    props.items.length > limit() ? props.items.slice(0, limit()) : props.items
  )
  return (
    <section aria-labelledby={`${id()}-label`} data-task-group={props.label.toLowerCase()}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        id={`${id()}-label`}
        aria-expanded={props.open ? 'true' : 'false'}
        aria-controls={id()}
        onClick={() => props.onToggle()}
      >
        <span class="text-muted-foreground">
          {props.label} · {props.items.length}
        </span>
        <Show when={props.open} fallback={<ChevronRight aria-hidden="true" />}>
          <ChevronDown aria-hidden="true" />
        </Show>
      </Button>
      <Show when={props.open}>
        <ul id={id()} class="m-0 flex list-none flex-col p-0">
          <For each={mounted()} keyed={(item) => item.id}>
            {(item) => (
              <li>
                <Show
                  when={props.rowActions}
                  fallback={
                    <TaskOverviewRow
                      item={item()}
                      now={props.now}
                      context={props.context?.(item())}
                      selected={item().id === props.selectedId}
                      onOpen={() => props.onOpen(item())}
                    />
                  }
                >
                  {(actions) => (
                    <TaskRowMenu
                      item={item()}
                      actions={actions()}
                      onOpen={() => props.onOpen(item())}
                    >
                      <TaskOverviewRow
                        item={item()}
                        now={props.now}
                        context={props.context?.(item())}
                        selected={item().id === props.selectedId}
                        onOpen={() => props.onOpen(item())}
                      />
                    </TaskRowMenu>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
        {/* Keyed by the limit: a page too short to push the end away asks for the next at once. */}
        <Show when={props.items.length > limit() ? limit() : undefined} keyed>
          {(_page) => (
            <TaskGroupEnd onVisible={() => setLimit((current) => current + TASK_GROUP_PAGE)} />
          )}
        </Show>
      </Show>
    </section>
  )
}

/** Follows a group's last mounted row and asks for the next page within a few rows of view. */
function TaskGroupEnd(props: { onVisible: () => void }) {
  let marker: HTMLDivElement | undefined
  onSettled(() => {
    if (!marker) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) props.onVisible()
      },
      { root: marker.closest('[data-tasks-body]'), rootMargin: '0px 0px 800px 0px' }
    )
    observer.observe(marker)
    return () => observer.disconnect()
  })
  return <div ref={(element) => (marker = element)} aria-hidden="true" data-task-group-end="" />
}

/** A row's right-click menu: Open, then Mark as done or Reopen, as the task's state allows. */
function TaskRowMenu(props: {
  item: TaskOverviewItem
  actions: TaskRowActions
  onOpen: () => void
  children: JSX.Element
}) {
  const writable = () => !props.item.task.readOnly
  const reopenable = () =>
    writable() && Boolean(props.actions.reopen && taskReopenTarget(props.item.task))
  const completable = () =>
    writable() && Boolean(props.actions.complete) && props.item.status !== 'resolved'
  return (
    <ContextMenu>
      <ContextMenuTrigger class="contents" data-task-row-menu={props.item.id}>
        {props.children}
      </ContextMenuTrigger>
      <ContextMenuContent class="min-w-44">
        <ContextMenuItem onSelect={() => props.onOpen()}>Open</ContextMenuItem>
        <Show when={completable()}>
          <ContextMenuItem onSelect={() => void props.actions.complete?.(props.item)}>
            Mark as done
          </ContextMenuItem>
        </Show>
        <Show when={reopenable()}>
          <ContextMenuItem onSelect={() => void props.actions.reopen?.(props.item)}>
            Reopen
          </ContextMenuItem>
        </Show>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function TaskOverviewRow(props: {
  item: TaskOverviewItem
  now: number
  /** Whose task it is, between its status and its update. */
  context?: string
  selected?: boolean
  onOpen: () => void
}) {
  const label = () => TASK_OVERVIEW_STATUS_LABELS[props.item.status]
  return (
    <Button
      type="button"
      variant={props.selected ? 'secondary' : 'ghost'}
      class="h-auto w-full min-w-0 items-start justify-start"
      title={props.item.title}
      aria-current={props.selected ? 'true' : undefined}
      data-task-row={props.item.id}
      data-task-status={props.item.status}
      onClick={() => props.onOpen()}
    >
      <span class="flex w-full min-w-0 items-start gap-3 py-1.5">
        <TaskStatusRing kind={props.item.status} class="mt-0.5" />
        <span class="flex min-w-0 flex-1 flex-col gap-0.5 text-start font-normal">
          <span class="flex min-w-0 items-baseline gap-2">
            <span
              class={cn(
                'min-w-0 flex-1 truncate text-sm font-medium',
                props.item.status === 'resolved' && 'text-muted-foreground'
              )}
            >
              {props.item.title}
            </span>
            <span class="shrink-0 text-xs text-muted-foreground tabular-nums">
              {compactAge(props.item.updatedAt, props.now)}
            </span>
          </span>
          <span class="min-w-0 truncate text-xs text-muted-foreground">
            {/* On the selected row's tint the status colours read below 4.5:1. */}
            <span
              class={props.selected ? 'text-foreground' : TASK_STATUS_TEXT[props.item.status]}
              data-task-status-word=""
            >
              {label()}
            </span>
            <Show when={props.context}>{(context) => <> · {context()}</>}</Show>
            <Show when={props.item.update}>{(update) => <> · {update()}</>}</Show>
          </span>
        </span>
      </span>
    </Button>
  )
}

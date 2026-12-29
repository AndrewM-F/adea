import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js'
import { useNavigate, useParams } from '@tanstack/solid-router'
import { ListFilter, Search, SquareCheck, X } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { TaskOverviewList } from '@adea-ai/workspace-ui/task-overview-list'
import {
  DEFAULT_TASK_OVERVIEW_QUERY,
  groupTaskOverview,
  TASK_OVERVIEW_FILTERS,
  TASK_OVERVIEW_STATUS_LABELS,
  type TaskOverviewItem,
  type TaskOverviewStatus,
} from '@adea-ai/workspace-ui/task-overview-model'

import { useRemoteBack } from '../../../lib/remote-back'
import { isOffline } from '../../../lib/offline/status'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import {
  inRemoteTaskScope,
  remoteTaskActions,
  remoteTaskContext,
  remoteTaskPath,
  taskReplyDrafts as drafts,
  useRemoteTasks,
} from '../../../lib/remote-tasks'
import { RemotePage } from '../shell/remote-page'
import { AddTask } from './add-task'
import { createListPlace } from './list-place'
import { useNow } from './conversation-tasks'
import { TaskFilters, type TaskFilterState } from './task-filters'
import { TaskPanel } from './task-panel'

const ALL_TASKS: TaskFilterState = { query: DEFAULT_TASK_OVERVIEW_QUERY, scope: {} }
const useTaskListPlace =
  createListPlace<
    Readonly<{ filter: TaskFilterState; importantOpen: boolean; resolvedOpen: boolean }>
  >()
/** Below this the sheets come from the bottom edge, in a thumb's reach. */
const PHONE_QUERY = '(max-width: 767px)'
/** From here the list stays beside the open task. */
const BESIDE_QUERY = '(min-width: 1024px)'

const names = (rows: readonly Readonly<{ name: string }>[]) =>
  rows.map(({ name }) => name).join(', ')

/** A browser leaves a button that is partly in view as it is when the keyboard reaches it. */
const showFocused = ({ target }: Event) => {
  if (target instanceof HTMLElement && target.matches(':focus-visible'))
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

/**
 * Tasks (Octy Mobile T1–T8, web): every task in the account's workspaces, whatever conversation is
 * open. A phone shows the list or the open task; from 1024px they sit side by side. The open task
 * is the address (`/tasks/<workspace>/<task>`), so a link, Back and a reload all lead to it.
 */
export function TasksPage() {
  const { state, refresh } = useRemoteTasks()
  const navigate = useNavigate()
  // Named here: the type of every route's parameters together is too large to look one up in.
  const params: () => Readonly<{ workspaceId?: string; taskId?: string }> = useParams({
    strict: false,
  })
  const now = useNow()
  const data = () => state().data

  // ---- The list ------------------------------------------------------------------------------
  const place = useTaskListPlace()
  const [filter, setFilter] = createSignal<TaskFilterState>(place.view?.filter ?? ALL_TASKS)
  const [filtering, setFiltering] = createSignal(false)
  const [searching, setSearching] = createSignal(Boolean(place.view?.filter.query.search))
  const [importantOpen, setImportantOpen] = createSignal(place.view?.importantOpen ?? true)
  const [resolvedOpen, setResolvedOpen] = createSignal(place.view?.resolvedOpen ?? false)
  let listPane: HTMLElement | undefined
  let searchInput: HTMLInputElement | undefined
  let searchButton: HTMLElement | undefined
  const taskScope = createMemo(() => filter().scope)
  const scoped = createMemo(() => {
    const currentScope = taskScope()
    return (data()?.items ?? []).filter((item) => inRemoteTaskScope(item, currentScope))
  })
  const groups = createMemo(() => groupTaskOverview(scoped(), filter().query))
  const narrowed = () => {
    const { query, scope } = filter()
    return (
      query.statuses.size > 0 ||
      query.projectId !== undefined ||
      scope.workspaceId !== undefined ||
      scope.agentId !== undefined
    )
  }
  const filterChanged = () => narrowed() || filter().query.sort !== 'priority'
  const setSearch = (search: string) =>
    setFilter((current) => ({ ...current, query: { ...current.query, search } }))
  const closeSearch = () => {
    setSearching(false)
    setSearch('')
    queueMicrotask(() => searchButton?.focus())
  }
  const toggleStatus = (status: TaskOverviewStatus) =>
    setFilter((current) => {
      const statuses = new Set(current.query.statuses)
      if (!statuses.delete(status)) statuses.add(status)
      return { ...current, query: { ...current.query, statuses } }
    })
  const reset = () => {
    setFilter(ALL_TASKS)
    setSearching(false)
  }

  const [phone, setPhone] = createSignal(window.matchMedia(PHONE_QUERY).matches)
  onSettled(() => {
    const media = window.matchMedia(PHONE_QUERY)
    const width = () => setPhone(media.matches)
    media.addEventListener('change', width)
    return () => media.removeEventListener('change', width)
  })
  const side = () => (phone() ? 'bottom' : 'end')
  createNoticeToast(
    () => {
      // Octy says once for every page that it is offline, and how old what it shows is.
      if (!data() || isOffline()) return undefined
      if (state().error) return 'Tasks could not be refreshed. These are from the last read.'
      const failed = data()?.failed ?? []
      return failed.length ? `Tasks from ${names(failed)} could not be read.` : undefined
    },
    { key: 'octy-tasks-read' }
  )

  // ---- The open task -------------------------------------------------------------------------
  const selected = createMemo(() => {
    const { workspaceId, taskId } = params()
    return workspaceId && taskId ? { workspaceId, taskId } : undefined
  })
  const openItem = createMemo(() => {
    const target = selected()
    return target
      ? data()?.items.find(
          ({ id, task }) => id === target.taskId && task.workspaceId === target.workspaceId
        )
      : undefined
  })
  const open = (item: TaskOverviewItem) => void navigate({ to: remoteTaskPath(item.task) })
  createEffect(
    () => selected()?.taskId,
    (id, was) => {
      if (id || !was) return
      // The task that had the keyboard is gone; the list goes on from its row.
      queueMicrotask(() =>
        listPane?.querySelector<HTMLElement>(`[data-task-row="${CSS.escape(was)}"]`)?.focus()
      )
    }
  )
  /** Paging through tasks stays one step in the history, so Back leads to the list. */
  const turnTo = (item: TaskOverviewItem) =>
    void navigate({ to: remoteTaskPath(item.task), replace: true })
  const goBack = useRemoteBack()
  const close = () => goBack('/tasks')
  const position = (item: TaskOverviewItem) => {
    const resolved = item.status === 'resolved'
    const list = resolved ? groups().resolved : groups().important
    const index = list.findIndex(({ id }) => id === item.id)
    const previous = index > 0 ? list[index - 1] : undefined
    const next = index >= 0 ? list[index + 1] : undefined
    return {
      label: resolved ? 'Resolved' : 'Important',
      index: Math.max(index, 0),
      total: Math.max(list.length, 1),
      ...(previous ? { onPrevious: () => turnTo(previous) } : {}),
      ...(next ? { onNext: () => turnTo(next) } : {}),
    }
  }
  // Replies begun and not sent. A task that resolved or left the list takes its draft with it.
  createEffect(
    () => data()?.items,
    (items) => {
      if (items)
        drafts.keepOnly(
          new Set(items.filter(({ status }) => status !== 'resolved').map(({ id }) => id))
        )
    }
  )

  place.keep(
    () => data() !== undefined && (!selected() || window.matchMedia(BESIDE_QUERY).matches),
    () => ({ filter: filter(), importantOpen: importantOpen(), resolvedOpen: resolvedOpen() })
  )

  // ---- A row's own menu ----------------------------------------------------------------------
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(failure, { key: 'octy-tasks-action' })
  const run = async (action: () => Promise<unknown>, failed: string) => {
    setFailure(undefined)
    try {
      await action()
    } catch {
      setFailure(failed)
      void refresh()
    }
  }

  const empty = () => (
    <Show
      when={(data()?.items.length ?? 0) > 0 && (narrowed() || filter().query.search.trim())}
      fallback={
        <Show
          when={data()?.workspaces.length}
          fallback={
            <EmptyState
              icon={<SquareCheck aria-hidden="true" />}
              title="Nothing on the board"
              detail="Open ADEA on your computer once to set up Octy."
            />
          }
        >
          <EmptyState
            icon={<SquareCheck aria-hidden="true" />}
            title="Nothing on the board"
            detail="Add a task below, or ask Octy to take something on."
            actionLabel="Ask Octy"
            action={() => void navigate({ to: '/agents' })}
          />
        </Show>
      }
    >
      <EmptyState
        title="No tasks match"
        detail="Try other words or fewer filters."
        actionLabel="Show all tasks"
        action={reset}
      />
    </Show>
  )

  const toolbar = () => (
    <div class="flex flex-col gap-2 px-4 py-2">
      <Show
        when={searching()}
        fallback={
          <div class="flex items-center gap-2">
            <h2 class="text-muted-foreground min-w-0 flex-1 truncate text-sm">
              {narrowed() ? 'Filtered tasks' : 'All tasks'}
            </h2>
            <ActionButton
              ref={(element: HTMLElement) => (searchButton = element)}
              variant="ghost"
              size="icon-sm"
              touchTarget="comfortable"
              tooltip="Search tasks"
              aria-label="Search tasks"
              onClick={() => {
                setSearching(true)
                queueMicrotask(() => searchInput?.focus())
              }}
            >
              <Search aria-hidden="true" />
            </ActionButton>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              touchTarget="comfortable"
              class="relative"
              tooltip="Sort and filter"
              aria-label={filterChanged() ? 'Sort and filter, changed' : 'Sort and filter'}
              onClick={() => setFiltering(true)}
            >
              <ListFilter aria-hidden="true" />
              <Show when={filterChanged()}>
                <DotBadge placement="corner" />
              </Show>
            </ActionButton>
          </div>
        }
      >
        <div class="flex items-center gap-2">
          <InputGroup class="min-w-0 flex-1">
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              ref={(element) => (searchInput = element)}
              class="min-h-11"
              type="search"
              placeholder="Search tasks"
              aria-label="Search tasks"
              value={filter().query.search}
              onInput={(event) => setSearch(event.currentTarget.value)}
              onKeyDown={(event) => event.key === 'Escape' && closeSearch()}
            />
          </InputGroup>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            tooltip="Close search"
            aria-label="Close search"
            onClick={closeSearch}
          >
            <X aria-hidden="true" />
          </ActionButton>
        </div>
        <div
          class="-mx-1 flex gap-2 overflow-x-auto px-1 py-2"
          role="group"
          aria-label="Filter by status"
          onFocusIn={showFocused}
        >
          <For each={TASK_OVERVIEW_FILTERS}>
            {(status) => (
              <Button
                variant={filter().query.statuses.has(status) ? 'secondary' : 'outline'}
                size="sm"
                touchTarget="comfortable"
                class="scroll-mx-1 shrink-0"
                aria-pressed={filter().query.statuses.has(status) ? 'true' : 'false'}
                onClick={() => toggleStatus(status)}
              >
                {TASK_OVERVIEW_STATUS_LABELS[status]}
              </Button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )

  return (
    <RemotePage title="Tasks" layout="fill" immersive={selected() !== undefined}>
      <Switch>
        <Match when={state().error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your tasks."
            actionLabel="Sign in"
            action={() =>
              window.location.assign(
                `/auth/sign-in?returnTo=${encodeURIComponent(window.location.pathname)}`
              )
            }
          />
        </Match>
        <Match when={!data() && state().loading}>
          <div class="px-4 py-3">
            <LoadingSkeleton label="Loading tasks" count={5} />
          </div>
        </Match>
        <Match when={!data()}>
          <EmptyState
            announceAs="alert"
            title={isOffline() ? 'You’re offline' : 'Can’t load your tasks'}
            detail={
              isOffline()
                ? 'Your tasks show here once you’re connected.'
                : 'Check your connection and try again.'
            }
            actionLabel="Try again"
            action={() => void refresh()}
          />
        </Match>
        <Match when={data()}>
          {(tasks) => (
            <div class="flex min-h-0 min-w-0 flex-1">
              <section
                ref={(element) => (listPane = element)}
                aria-label="Task list"
                data-octy-task-list={searching() ? 'search' : ''}
                class={cn(
                  'border-border flex min-h-0 min-w-0 flex-1 flex-col lg:max-w-sm lg:border-e',
                  {
                    'max-lg:hidden': selected() !== undefined,
                  }
                )}
              >
                {/* With large text in a short window all of it scrolls (globals.css), since the
                    toolbar and the field alone would fill the page. */}
                <div
                  ref={place.aroundRef}
                  data-octy-task-pane=""
                  class="flex h-full min-h-0 flex-col overflow-hidden"
                >
                  {toolbar()}
                  <div
                    ref={place.ref}
                    data-octy-task-rows=""
                    class="min-h-0 flex-1 overflow-y-auto px-2 pb-4"
                  >
                    <TaskOverviewList
                      groups={groups()}
                      now={now()}
                      selectedId={selected()?.taskId}
                      importantOpen={importantOpen()}
                      // A search looks through finished tasks too.
                      resolvedOpen={resolvedOpen() || filter().query.search.trim() !== ''}
                      onToggleImportant={() => setImportantOpen((value) => !value)}
                      onToggleResolved={() => setResolvedOpen((value) => !value)}
                      onOpen={open}
                      context={(item) => remoteTaskContext(item, tasks().workspaces)}
                      rowActions={{
                        complete: (item) =>
                          run(
                            () => remoteTaskActions.complete(item.task),
                            'This task could not be marked done. Try again.'
                          ),
                        reopen: (item) =>
                          run(
                            () => remoteTaskActions.reopen(item.task),
                            'This task could not be reopened. Try again.'
                          ),
                      }}
                      empty={empty()}
                    />
                  </div>
                  <Show when={tasks().workspaces.length}>
                    <AddTask
                      workspaces={tasks().workspaces}
                      workspaceId={filter().scope.workspaceId}
                      projectId={filter().query.projectId}
                      side={side()}
                      onAdded={() => setImportantOpen(true)}
                    />
                  </Show>
                </div>
              </section>
              <section
                aria-label="Task"
                class={cn('flex min-h-0 min-w-0 flex-1 flex-col', {
                  'max-lg:hidden': selected() === undefined,
                })}
              >
                <Show
                  when={selected()}
                  fallback={
                    <EmptyState
                      class="my-auto"
                      icon={<SquareCheck aria-hidden="true" />}
                      title="Pick a task"
                      detail="Its steps, approvals and results show here."
                    />
                  }
                >
                  <Show
                    when={openItem()?.id}
                    keyed
                    fallback={
                      <EmptyState
                        class="my-auto"
                        title={
                          tasks().failed.some(({ id }) => id === selected()?.workspaceId)
                            ? 'Can’t load this task'
                            : 'Task not found'
                        }
                        detail="It may have been archived, or be in a workspace you no longer have."
                        actionLabel="All tasks"
                        action={close}
                      />
                    }
                  >
                    {(id) => (
                      <div class="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col max-md:pt-safe">
                        <TaskPanel
                          item={openItem()!}
                          workspace={tasks().workspaces.find(
                            (workspace) => workspace.id === selected()?.workspaceId
                          )}
                          now={now()}
                          position={position(openItem()!)}
                          draft={drafts.get(id)}
                          onDraft={(text) => drafts.set(id, text)}
                          onBack={close}
                          onStale={() => void refresh()}
                        />
                      </div>
                    )}
                  </Show>
                </Show>
              </section>
            </div>
          )}
        </Match>
      </Switch>
      <TaskFilters
        open={filtering()}
        onOpenChange={setFiltering}
        side={side()}
        workspaces={data()?.workspaces ?? []}
        state={filter()}
        onChange={setFilter}
        onReset={reset}
      />
    </RemotePage>
  )
}

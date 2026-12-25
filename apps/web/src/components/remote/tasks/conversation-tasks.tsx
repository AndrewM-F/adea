import { createMemo, createSignal, For, Match, onSettled, Switch } from 'solid-js'
import { Link, useNavigate } from '@tanstack/solid-router'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { TaskOverviewRow } from '@adea-ai/workspace-ui/task-overview-list'
import {
  DEFAULT_TASK_OVERVIEW_QUERY,
  groupTaskOverview,
} from '@adea-ai/workspace-ui/task-overview-model'

import {
  inRemoteTaskScope,
  remoteTaskContext,
  remoteTaskPath,
  useRemoteTasks,
} from '../../../lib/remote-tasks'

/** The time a list's ages are read against, moving while someone is looking. */
export function useNow() {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => visibleInterval(() => setNow(Date.now()), 30_000))
  return now
}

/**
 * The open conversation's tasks, for the panel beside it (`RemotePage`'s `aside`): the same rows as
 * the Tasks page, only this conversation's. A row opens the task there.
 */
export function ConversationTasks(props: { workspaceId: string; channelId: string }) {
  const { state, refresh } = useRemoteTasks()
  const navigate = useNavigate()
  const now = useNow()
  const groups = createMemo(() => {
    const data = state().data
    if (!data) return undefined
    const scope = { workspaceId: props.workspaceId, channelId: props.channelId }
    return groupTaskOverview(
      data.items.filter((item) => inRemoteTaskScope(item, scope)),
      DEFAULT_TASK_OVERVIEW_QUERY
    )
  })
  const shown = () => [...(groups()?.important ?? []), ...(groups()?.resolved ?? [])]
  return (
    <section aria-label="Tasks in this conversation" class="flex min-w-0 flex-col gap-3">
      <div class="flex items-center gap-2">
        <h2 class="min-w-0 flex-1 truncate text-sm font-medium">Tasks in this conversation</h2>
        <Button as={Link} to="/tasks" variant="ghost" size="sm" class="shrink-0">
          All tasks
        </Button>
      </div>
      <Switch>
        <Match when={!groups() && state().loading}>
          <LoadingSkeleton label="Loading tasks" count={3} />
        </Match>
        <Match when={!groups()}>
          <EmptyDescription role="status">
            Tasks could not be read right now.{' '}
            <Button size="sm" variant="ghost" onClick={() => void refresh()}>
              Retry
            </Button>
          </EmptyDescription>
        </Match>
        <Match when={shown().length === 0}>
          <EmptyDescription>Nothing here yet. Work Octy takes on shows up here.</EmptyDescription>
        </Match>
        <Match when={shown().length > 0}>
          <ul class="m-0 flex list-none flex-col p-0">
            <For each={shown()} keyed={(item) => item.id}>
              {(item) => (
                <li>
                  <TaskOverviewRow
                    item={item()}
                    now={now()}
                    context={remoteTaskContext(item(), state().data?.workspaces ?? [])}
                    onOpen={() => void navigate({ to: remoteTaskPath(item().task) })}
                  />
                </li>
              )}
            </For>
          </ul>
        </Match>
      </Switch>
    </section>
  )
}

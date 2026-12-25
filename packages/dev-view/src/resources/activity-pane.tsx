/*
 * Activity section (#424): the Agents pane's operational view of running
 * harness runs — who is working, what needs attention, elapsed time, and a
 * cancel control that rides the session-scoped, generation-fenced
 * `dev.session.cancelHarness` command. The section never fabricates state:
 * rows come only from the harness substrate's run records, and a session
 * without a live generation offers no cancel control.
 */
import type { DevError, HarnessRun } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import '@adea-ai/app-ui/dev-view.css'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import './resources-pane.css'
import { Square } from '@lucide/solid'
import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js'
import { cn } from '@adea-ai/ui/lib/utils'

import { HARNESS_RUNS_POLL_MS } from '../agents/harness-status-model'
import { createPoll } from '../polling'
import { createShownResource } from '../shown-resource'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  hasDevUtilitySession,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'
import { commandError, executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import { ACTIVITY_STATE_LABELS, activityRows, formatElapsed } from './activity-model'
import { createActivityRowList } from './activity-rows'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'

export type ActivityPaneProps = {
  context: DevUtilityContextReader
}

export function ActivityPane(props: ActivityPaneProps) {
  const context = () => props.context()
  const runtime = () => context().runtime
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())
  const contextKey = () => {
    const current = context()
    return current.runtime.state().status === 'ready' && hasDevUtilitySession(current)
      ? devUtilityContextKey(current)
      : undefined
  }

  const [runs, { refetch: refetchRuns }] = createShownResource<
    Readonly<{ contextKey?: string; items: readonly HarnessRun[] }>,
    string
  >(contextKey, async (key, info) => {
    const fence = fences.capture('session')
    if (!key || !fence || devUtilityContextKey(fence.context) !== key)
      return { items: [] as readonly HarnessRun[] }
    const page = await readDevUtilityCommand<{ items: readonly HarnessRun[] }>(
      fence,
      'dev.harness.runs',
      { runtimeSessionId: fence.context.runtimeSessionId! }
    ).catch((error: unknown) => {
      // A quiet re-read that fails keeps the rows it could not replace.
      if (info.refetching === 'poll' && info.value?.contextKey === key) return info.value
      throw error
    })
    return {
      contextKey: key,
      items: (page?.items ?? []).filter(
        (run) =>
          run.runtimeSessionId === fence.context.runtimeSessionId &&
          sameScope(run.scope, fence.context.scope)
      ),
    }
  })

  createPoll(() => refetchRuns('poll'), HARNESS_RUNS_POLL_MS, { immediate: false })

  const generationFor = (runtimeSessionId: string): number | undefined =>
    runtimeSessionId === context().runtimeSessionId ? context().sessionGeneration : undefined

  const [actionError, setActionError] = createSignal<DevError | undefined>(undefined)
  createNoticeToast(
    () => {
      const error = actionError()
      return error ? `${error.code}: ${error.message}` : undefined
    },
    { key: 'resources-activity-action' }
  )
  const [busy, setBusy] = createSignal(false)
  createEffect(contextKey, () => {
    setActionError(undefined)
    setBusy(false)
  })

  async function cancelRun(row: { runtimeSessionId: string; id: string }): Promise<void> {
    const fence = fences.capture('session')
    if (
      busy() ||
      !fence ||
      row.runtimeSessionId !== fence.context.runtimeSessionId ||
      fence.context.sessionGeneration === undefined
    )
      return
    setBusy(true)
    setActionError(undefined)
    try {
      // The run is named by its id; the session may have moved on since this window read it (a
      // resume, a launch elsewhere), so its generation is read as it is now.
      const listed = await executeDevUtilityCommand<{
        items: readonly { id: string; generation: number }[]
      }>(fence, 'dev.session.list', { runtimeSessionId: row.runtimeSessionId, limit: 1 })
      const generation =
        listed.items.find((session) => session.id === row.runtimeSessionId)?.generation ??
        fence.context.sessionGeneration
      await executeDevUtilityCommand<HarnessRun>(
        fence,
        'dev.session.cancelHarness',
        {
          runtimeSessionId: row.runtimeSessionId,
          expectedGeneration: generation,
          harnessRunId: row.id,
        },
        { kind: 'runtime_session', id: row.runtimeSessionId, generation }
      )
      if (!fence.isCurrent()) return
      await refetchRuns()
    } catch (error) {
      if (fence.isCurrent() && !isDevUtilityContextChanged(error))
        setActionError(commandError(error))
    } finally {
      if (fence.isCurrent()) setBusy(false)
    }
  }

  const rows = createActivityRowList(() => {
    const current = context()
    return activityRows(
      (runs()?.contextKey === contextKey() ? runs()?.items : undefined)?.filter(
        (run) =>
          run.runtimeSessionId === current.runtimeSessionId && sameScope(run.scope, current.scope)
      ) ?? [],
      Date.now()
    )
  })

  // The row whose Stop has the focus. An agent that ends takes its Stop with it: its row, or the
  // section when that went too, takes the focus instead of the page.
  let pane: HTMLDivElement | undefined
  let focusedRow: string | undefined
  createEffect(
    () =>
      rows()
        .filter((row) => row.attention || row.running)
        .map((row) => row.id),
    (stoppable) => {
      if (focusedRow === undefined || stoppable.includes(focusedRow)) return
      const id = focusedRow
      focusedRow = undefined
      const active = document.activeElement
      if (active && active !== document.body) return
      const row = [...(pane?.querySelectorAll<HTMLElement>('[data-run]') ?? [])].find(
        (item) => item.dataset['run'] === id
      )
      ;(row ?? pane)?.focus()
    }
  )

  return (
    <div
      class="dev-activity"
      role="region"
      aria-label="Activity"
      tabindex="-1"
      ref={(element) => (pane = element)}
    >
      <Show
        when={hasDevUtilitySession(context())}
        fallback={
          <p class="dev-resources__unavailable" role="status">
            No session attached.
          </p>
        }
      >
        <Show
          when={runtime().state().status === 'ready'}
          fallback={<p class="dev-resources__unavailable">Runtime unavailable</p>}
        >
          <Show
            when={rows().length > 0}
            fallback={<p class="dev-resources__note">No harness activity for this scope.</p>}
          >
            <ul class="dev-resources__list">
              <For each={rows()}>
                {(row) => (
                  <li
                    data-run={row.id}
                    tabindex="-1"
                    class={cn('dev-activity__row', {
                      'dev-activity__row--attention': row.attention,
                    })}
                  >
                    <span class="dev-activity__row-title">
                      <span title={row.modelId ? `${row.agent} · ${row.modelId}` : row.agent}>
                        {row.agent}
                        <Show when={row.modelId !== undefined}> · {row.modelId}</Show>
                      </span>
                      <StatusChip
                        label={ACTIVITY_STATE_LABELS[row.state]}
                        tone={row.attention ? 'warning' : row.running ? 'info' : 'neutral'}
                      />
                    </span>
                    <span class="dev-resources__row-detail">
                      <Show when={row.elapsedMs !== undefined} fallback={<span>not started</span>}>
                        elapsed {formatElapsed(row.elapsedMs!)}
                      </Show>
                    </span>
                    <Show when={row.attention || row.running}>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        aria-label={`Stop ${row.agent}`}
                        disabled={generationFor(row.runtimeSessionId) === undefined}
                        aria-disabled={busy() ? 'true' : undefined}
                        onFocus={() => (focusedRow = row.id)}
                        onBlur={(event) => {
                          if (event.currentTarget.isConnected) focusedRow = undefined
                        }}
                        title={
                          generationFor(row.runtimeSessionId) === undefined
                            ? 'The session generation is unknown; cancel is unavailable'
                            : 'Cancel this run'
                        }
                        onClick={() => void cancelRun(row)}
                      >
                        <Square aria-hidden="true" /> Stop
                      </Button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </Show>
    </div>
  )
}

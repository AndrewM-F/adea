/*
 * Run history pane (#400): bounded, newest-first HarnessRun history built by
 * the pure model. Rows are redacted by construction (opaque IDs, no paths or
 * prompts), paged via a bounded limit (the list is virtualization-ready;
 * M12 renders the newest window), and offer resume/jump affordances through
 * caller-owned callbacks only.
 */
import type { HarnessRun } from '@adea-ai/types/dev-runtime'
import { modelDisplayName } from '@adea-ai/types/model-providers'
import { History } from '@lucide/solid'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { Entry, EntryList } from './history-parts'
import { buildRunHistoryRows, resumeBlockedCopy, type RunHistoryRow } from './run-history-model'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'

const ROW_TONE: Record<RunHistoryRow['tone'], StatusTone> = {
  neutral: 'neutral',
  progress: 'pending',
  success: 'success',
  failure: 'danger',
  unknown: 'unknown',
}

export function RunHistoryPane(props: {
  runs: readonly HarnessRun[]
  limit?: number
  nowMs?: number
  capabilities?: ReadonlyMap<string, readonly string[]> | undefined
  onResume?: ((row: RunHistoryRow) => void) | undefined
  /** A resume is starting: no other starts beside it. */
  resuming?: boolean | undefined
  onJumpToSession?: (row: RunHistoryRow) => void
  onJumpToTerminal?: (row: RunHistoryRow) => void
}) {
  const rows = (): readonly RunHistoryRow[] =>
    buildRunHistoryRows(props.runs, {
      limit: props.limit,
      ...(props.nowMs !== undefined ? { nowMs: props.nowMs } : {}),
      ...(props.capabilities ? { capabilities: props.capabilities } : {}),
    })

  const body = (): JSX.Element => (
    <EntryList label="Harness run history">
      <For each={rows()}>
        {(row) => (
          <Entry>
            <div class="flex min-w-0 flex-col gap-1.5">
              <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <StatusChip label={row.stateLabel} tone={ROW_TONE[row.tone]} />
                <Text variant="micro" tone="muted">
                  gen {row.generation}
                </Text>
                <Show when={row.modelId}>
                  {(modelId) => (
                    <Text variant="micro" tone="muted">
                      {modelDisplayName(modelId())}
                    </Text>
                  )}
                </Show>
                <Show when={row.elapsedMs !== undefined}>
                  <Text variant="micro" tone="muted">
                    {formatElapsed(row.elapsedMs!)}
                  </Text>
                </Show>
              </div>
              <Show when={row.note ?? resumeBlockedCopy(row.resumeReason)}>
                {(why) => (
                  <Text variant="caption" tone="muted">
                    {why()}
                  </Text>
                )}
              </Show>
              <Show
                when={
                  (row.resumable && row.note === undefined && props.onResume) ||
                  props.onJumpToSession ||
                  props.onJumpToTerminal
                }
              >
                <div class="flex flex-wrap gap-2">
                  <Show when={row.resumable && row.note === undefined && props.onResume}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={props.resuming === true}
                      onClick={() => props.onResume?.(row)}
                      aria-label={`Resume harness run generation ${row.generation}`}
                    >
                      Resume
                    </Button>
                  </Show>
                  <Show when={props.onJumpToSession}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => props.onJumpToSession?.(row)}
                      aria-label={`Open conversation for run generation ${row.generation}`}
                    >
                      Conversation
                    </Button>
                  </Show>
                  <Show when={props.onJumpToTerminal}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => props.onJumpToTerminal?.(row)}
                      aria-label={`Open terminal for run generation ${row.generation}`}
                    >
                      Terminal
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>
          </Entry>
        )}
      </For>
    </EntryList>
  )

  return (
    <section aria-label="Run history" class="dev-run-history">
      <Show
        when={rows().length > 0}
        fallback={
          <EmptyState
            icon={<History aria-hidden="true" />}
            title="No harness runs yet"
            detail="Each agent run in this session shows up here."
          />
        }
      >
        {body()}
      </Show>
    </section>
  )
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${seconds % 60}s`
}

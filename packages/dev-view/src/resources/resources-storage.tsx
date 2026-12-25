/*
 * Storage tab: what Adea keeps on disk. Only the worktrees ADEA created count
 * as ADEA's; a project's own checkout (and adopted worktrees) are the
 * person's, so their dependencies and builds are listed apart and never added
 * to ADEA's total. Worktrees are measured lazily by the
 * host (a walk that is still running or ran out of budget says so), split
 * into source and dependency/build bytes; retained data is the read-only
 * breakdown the owning slices report. Unmeasured sizes render as unknown,
 * never as zero.
 */
import { For, Show } from 'solid-js'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'

import { SegmentBar, Swatch } from './resources-charts'
import { retainedGroups } from './resources-model'
import {
  formatSize,
  isAdeaWorktree,
  type StorageRow,
  type StorageTotals,
} from './resources-view-model'
import type { RetainedDataRecord } from '@adea-ai/types/dev-runtime'

const RETAINED_LABELS: Record<RetainedDataRecord['kind'], string> = {
  terminal: 'Terminal history',
  checkpoint: 'Terminal checkpoints',
  screenshot: 'Screenshots',
  browser_profile: 'Browser profiles',
  log: 'Logs',
  dependency_template: 'Dependency templates',
}

const STATE_LABELS: Record<StorageRow['state'], string> = {
  measured: '',
  measuring: 'Measuring',
  stale: 'Still measuring',
  unreadable: 'Unreadable',
  unknown: 'Not measured',
}

const BADGE_VARIANTS = {
  neutral: 'outline',
  success: 'success',
  warning: 'warning',
  danger: 'destructive',
  info: 'info',
} as const

function WorktreeGroup(props: {
  label: string
  detail: string
  rows: readonly StorageRow[]
  available: boolean
  empty: string
}) {
  return (
    <section class="dev-resources__group" aria-label={props.label}>
      <div class="dev-resources__group-header">
        <Text as="h3" variant="overline">
          {props.label}
        </Text>
        <span class="dev-resources__row-detail" title={props.detail}>
          {props.detail}
        </span>
        <span class="dev-resources__spacer" />
        <span class="dev-resources__row-detail">{props.rows.length}</span>
      </div>
      <Show
        when={props.available}
        fallback={
          <p class="dev-resources__note">Worktree sizes are not available on this runtime.</p>
        }
      >
        <Show
          when={props.rows.length > 0}
          fallback={<p class="dev-resources__note">{props.empty}</p>}
        >
          <ul class="dev-resources__list">
            <For each={props.rows}>
              {(row) => (
                <li class="dev-resources__storage-row">
                  <span class="dev-resources__row-main">
                    <span class="dev-resources__row-title">
                      <span class="dev-resources__code dev-resources__truncate" title={row.title}>
                        {row.title}
                      </span>
                    </span>
                    <span class="dev-resources__row-detail">
                      <Show
                        when={row.state === 'measured' || row.state === 'stale'}
                        fallback={
                          row.state === 'measuring' ? (
                            <Spinner size="inline" label={STATE_LABELS.measuring} />
                          ) : (
                            STATE_LABELS[row.state]
                          )
                        }
                      >
                        {formatSize(row.sourceBytes)} source · {formatSize(row.buildBytes)} builds
                        <Show when={row.state === 'stale'}> · {STATE_LABELS.stale}</Show>
                      </Show>
                    </span>
                  </span>
                  <span class="dev-resources__badges">
                    <For each={row.badges}>
                      {(badge) => (
                        <Badge variant={BADGE_VARIANTS[badge.tone]} size="sm">
                          {badge.label}
                        </Badge>
                      )}
                    </For>
                  </span>
                  <span class="dev-resources__server-memory">{formatSize(row.totalBytes)}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  )
}

export function StorageTab(props: {
  rows: readonly StorageRow[]
  totals: StorageTotals
  retained: readonly RetainedDataRecord[]
  diskFreeBytes?: number
  available: boolean
}) {
  const groups = () => retainedGroups(props.retained)
  return (
    <div class="dev-resources__tab">
      <div class="dev-resources__hero">
        <div class="dev-resources__hero-line">
          <span class="dev-resources__hero-value">{formatSize(props.totals.totalBytes)}</span>
          <span class="dev-resources__row-detail">on disk from ADEA</span>
          <span class="dev-resources__spacer" />
          <Show when={props.diskFreeBytes !== undefined}>
            <span class="dev-resources__row-detail">{formatSize(props.diskFreeBytes)} free</span>
          </Show>
        </div>
        <SegmentBar
          label={`Storage: worktree source ${formatSize(props.totals.sourceBytes)}, builds and dependencies ${formatSize(props.totals.buildBytes)}, retained data ${formatSize(props.totals.retainedBytes)}`}
          parts={[
            { value: props.totals.sourceBytes, tone: 'source' },
            { value: props.totals.buildBytes, tone: 'build' },
            { value: props.totals.retainedBytes, tone: 'retained' },
          ]}
        />
        <div class="dev-resources__legend">
          <span class="dev-resources__legend-item">
            <Swatch tone="source" />
            Worktree source{' '}
            <span class="dev-resources__legend-value">{formatSize(props.totals.sourceBytes)}</span>
          </span>
          <span class="dev-resources__legend-item">
            <Swatch tone="build" />
            Builds &amp; dependencies{' '}
            <span class="dev-resources__legend-value">{formatSize(props.totals.buildBytes)}</span>
          </span>
          <span class="dev-resources__legend-item">
            <Swatch tone="retained" />
            Retained data{' '}
            <span class="dev-resources__legend-value">
              {formatSize(props.totals.retainedBytes)}
            </span>
          </span>
        </div>
        <Show when={props.totals.checkoutBytes}>
          {(checkouts) => (
            <p class="dev-resources__note">
              Your own checkouts hold another {formatSize(checkouts())}, mostly their own
              dependencies and builds. They’re yours, so they aren’t counted here.
            </p>
          )}
        </Show>
        <Show when={props.totals.partial && props.rows.length > 0}>
          <p class="dev-resources__note">Some worktrees are still being measured.</p>
        </Show>
      </div>

      <WorktreeGroup
        label="ADEA worktrees"
        detail="Made by ADEA"
        rows={props.rows.filter((row) => isAdeaWorktree(row.worktree))}
        available={props.available}
        empty="ADEA hasn’t made any worktrees here."
      />
      <Show when={props.rows.some((row) => !isAdeaWorktree(row.worktree))}>
        <WorktreeGroup
          label="Your checkouts"
          detail="Your own folders · not counted as ADEA’s"
          rows={props.rows.filter((row) => !isAdeaWorktree(row.worktree))}
          available={props.available}
          empty=""
        />
      </Show>

      <section class="dev-resources__group" aria-label="Retained data">
        <div class="dev-resources__group-header">
          <Text as="h3" variant="overline">
            Retained data
          </Text>
          <span class="dev-resources__row-detail">Kept by ADEA outside worktrees</span>
        </div>
        <Show
          when={groups().length > 0}
          fallback={<p class="dev-resources__note">No retained data reported.</p>}
        >
          <ul class="dev-resources__list">
            <For each={groups()}>
              {(group) => (
                <li class="dev-resources__storage-row">
                  <span class="dev-resources__row-main">
                    <span class="dev-resources__row-title">{RETAINED_LABELS[group.kind]}</span>
                    <span class="dev-resources__row-detail">
                      {group.count} {group.count === 1 ? 'item' : 'items'}
                    </span>
                  </span>
                  <span class="dev-resources__badges">
                    <Show when={group.protectedBytes > 0}>
                      <StatusChip
                        tone="neutral"
                        label="Protected"
                        detail="Deletion follows the owning slice's own re-proved path"
                      />
                    </Show>
                  </span>
                  <span class="dev-resources__server-memory">{formatSize(group.totalBytes)}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  )
}

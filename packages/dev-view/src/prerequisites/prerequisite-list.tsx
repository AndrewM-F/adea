// The prerequisite rows Settings › Machines › Execution, onboarding and the new-session menu all
// mount: one row per prerequisite a mode needs or recommends, with its state, version or reason,
// install progress, and the actions that apply (Install, Retry, Cancel, Not now, Check again,
// Copy command, Learn more). Nothing installs without a click here. A target that is offline or
// read-only shows its last known state with every action off and says why.
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import type { PrerequisiteId, PrerequisiteMode } from '@adea-ai/types/dev-runtime'
import { createEffect, For, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { PrerequisiteFleet } from './fleet'
import { prerequisiteRows, type PrerequisiteAction, type PrerequisiteRow } from './model'

export const PREREQUISITE_ACTION_LABELS: Readonly<Record<PrerequisiteAction, string>> =
  Object.freeze({
    install: 'Install',
    retry: 'Retry',
    cancel: 'Cancel',
    defer: 'Not now',
    undefer: 'Set up',
    recheck: 'Check again',
    copy: 'Copy command',
    learn: 'Learn more',
  })

export type PrerequisiteListProps = Readonly<{
  rows: readonly PrerequisiteRow[]
  onAction: (id: PrerequisiteId, action: PrerequisiteAction) => void
  /** Set for an offline or read-only machine: actions are off and this says why. */
  readOnlyReason?: string
  /** The list's accessible name. */
  label?: string
  /** Opens a vendor page; defaults to a new window. */
  openLink?: (url: string) => void
  /** Copies a command; defaults to the clipboard. */
  copyText?: (text: string) => void
}>

const primary = (action: PrerequisiteAction) => action === 'install' || action === 'retry'

export function PrerequisiteList(props: PrerequisiteListProps): JSX.Element {
  const run = (row: PrerequisiteRow, action: PrerequisiteAction) => {
    if (props.readOnlyReason) return
    if (action === 'learn' && row.status.install.docsUrl) {
      const url = row.status.install.docsUrl
      if (props.openLink) props.openLink(url)
      else window.open(url, '_blank', 'noopener')
      return
    }
    if (action === 'copy' && row.status.install.command) {
      const command = row.status.install.command
      if (props.copyText) props.copyText(command)
      else void navigator.clipboard?.writeText(command)
      return
    }
    props.onAction(row.id, action)
  }
  // Install gives way to Cancel, and Cancel goes once it is done: the keys that were on the button
  // stay in its row, or in the list when the row has nothing left to do.
  let list: HTMLDivElement | undefined
  let focused: HTMLElement | undefined
  createEffect(
    () => props.rows,
    () => {
      const active = document.activeElement
      if (!focused || focused.isConnected || (active && active !== document.body)) return
      const row = list?.querySelector(`[data-prerequisite="${focused.dataset['row']}"]`)
      const next = (row?.querySelector('button') ?? list?.querySelector('button')) || undefined
      next?.focus()
    }
  )
  return (
    <div
      ref={(element) => (list = element)}
      class="flex min-w-0 flex-col gap-2"
      data-prerequisite-list
      onFocusIn={(event) => (focused = event.target as HTMLElement)}
      onFocusOut={(event) => {
        // Moving on is a choice; being taken out of the page is not.
        if (event.relatedTarget) focused = undefined
      }}
    >
      <Show when={props.readOnlyReason}>
        {(reason) => (
          <p class="text-sm text-muted-foreground" role="note">
            {reason()}
          </p>
        )}
      </Show>
      <ItemGroup listLabel={props.label ?? 'Prerequisites'}>
        {/* Keyed by id: each progress read is a fresh report, and new rows would drop the focus. */}
        <For each={props.rows} keyed={(row) => row.id}>
          {(row) => (
            <ItemGroupEntry variant="outline" size="sm" data-prerequisite={row().id}>
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <ItemTitle class="max-w-full min-w-0 flex-auto">
                  <span class="block truncate" title={row().label}>
                    {row().label}
                  </span>
                </ItemTitle>
                <StatusChip
                  tone={row().tone}
                  label={row().stateLabel}
                  data-prerequisite-state={row().status.state}
                />
              </div>
              <Show when={row().detail}>
                {(text) => (
                  <ItemDescription clamp={false}>
                    <span class="wrap-anywhere">{text()}</span>
                  </ItemDescription>
                )}
              </Show>
              <Show when={row().status.install.command && row().actions.includes('copy')}>
                <code
                  class="block truncate text-xs text-muted-foreground"
                  title={row().status.install.command}
                  data-prerequisite-command
                >
                  {row().status.install.command}
                </code>
              </Show>
              <Show when={row().status.job.state === 'running'}>
                <Progress
                  class="mt-1"
                  aria-label={`Installing ${row().label}`}
                  {...(row().percent === undefined
                    ? { indeterminate: true }
                    : { value: row().percent })}
                />
              </Show>
              <Show when={row().actions.length > 0}>
                <div class="mt-1.5 flex flex-wrap items-center justify-end gap-1.5">
                  <For each={row().actions}>
                    {(action) => (
                      <Button
                        type="button"
                        size="xs"
                        variant={primary(action) ? 'default' : 'outline'}
                        disabled={props.readOnlyReason !== undefined}
                        aria-label={`${PREREQUISITE_ACTION_LABELS[action]}: ${row().label}`}
                        data-prerequisite-action={action}
                        data-row={row().id}
                        onClick={() => run(row(), action)}
                      >
                        {PREREQUISITE_ACTION_LABELS[action]}
                      </Button>
                    )}
                  </For>
                </div>
              </Show>
            </ItemGroupEntry>
          )}
        </For>
      </ItemGroup>
    </div>
  )
}

/**
 * The list for one machine and mode over the shared fleet controller: what the Execution page,
 * onboarding and the new-session menu mount for the selected machine.
 */
export function MachinePrerequisiteList(
  props: Readonly<{
    fleet: PrerequisiteFleet
    machineId: string
    mode: PrerequisiteMode
    readOnlyReason?: string
    openLink?: (url: string) => void
    copyText?: (text: string) => void
  }>
): JSX.Element {
  const state = () => props.fleet.state(props.machineId)
  const rows = () => {
    const report = state().report
    return report ? prerequisiteRows(report, props.mode) : []
  }
  createNoticeToast(() => state().error, {
    key: `machine-prerequisites:${untrack(() => props.machineId)}`,
  })
  return (
    <div class="flex min-w-0 flex-col gap-2" data-machine-prerequisites={props.machineId}>
      <Show when={state().loading && !state().report}>
        <LoadingSkeleton label="Checking" count={3} />
      </Show>
      <Show when={state().report}>
        <PrerequisiteList
          rows={rows()}
          onAction={(id, action) => void props.fleet.act(props.machineId, id, action)}
          {...(props.readOnlyReason ? { readOnlyReason: props.readOnlyReason } : {})}
          {...(props.openLink ? { openLink: props.openLink } : {})}
          {...(props.copyText ? { copyText: props.copyText } : {})}
        />
      </Show>
    </div>
  )
}

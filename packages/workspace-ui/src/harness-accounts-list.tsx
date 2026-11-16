// The harnesses installed on this machine, in the order the person set: the top one starts new
// sessions. Drag a row, or focus its handle and use the arrow keys, to reorder; "Make default"
// lifts a row to the top. Each row shows the installed version, offers the update when a newer
// one is published, and (for a harness that takes one) names the account it uses in this workspace.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { GripVertical, Plus, RefreshCw } from 'lucide-solid'
import { createSignal, For, Show, type JSX } from 'solid-js'

import type { HarnessAccountRow } from './connections-model'
import { HarnessMark } from './harness-mark'
import { harnessOrder, sortByHarnessOrder, type HarnessOrderStore } from './harness-order'

export function HarnessAccountsList(props: {
  rows: readonly HarnessAccountRow[]
  busy: boolean
  onBind(row: HarnessAccountRow, value: string): void
  onAddAccount(row: HarnessAccountRow): void
  /** The harness whose update is running, if any. */
  updating?: string
  /** Runs the row's update command. Absent on a host that cannot update. */
  onUpdate?: (row: HarnessAccountRow) => void
  /** The inline form for the harness whose account is being added, if any. */
  addForm?: (row: HarnessAccountRow) => JSX.Element
  /** Overrides the device's shared order (tests). */
  order?: HarnessOrderStore
}) {
  const store = () => props.order ?? harnessOrder
  const ordered = () => sortByHarnessOrder(props.rows, (row) => row.harnessId, store().order())
  const [dragging, setDragging] = createSignal<string>()
  const [over, setOver] = createSignal<string>()
  const [announcement, setAnnouncement] = createSignal('')

  const announce = (id: string) => {
    const index = ordered().findIndex((row) => row.harnessId === id)
    const row = ordered()[index]
    if (row)
      setAnnouncement(
        `${row.displayName} moved to position ${index + 1} of ${ordered().length}${index === 0 ? ', now the default' : ''}.`
      )
  }
  // Moves among the rows on screen: a harness that is not installed here never takes a place.
  const nudge = (id: string, direction: -1 | 1) => {
    const list = ordered()
    const index = list.findIndex((row) => row.harnessId === id)
    const target = index + direction
    if (index === -1 || target < 0 || target >= list.length) return
    store().move(id, direction === -1 ? list[target]!.harnessId : list[target + 1]?.harnessId)
    announce(id)
    queueMicrotask(() =>
      document.querySelector<HTMLElement>(`[data-harness-handle="${id}"]`)?.focus()
    )
  }

  return (
    <>
      <ul class="divide-y divide-border" aria-label="Harnesses" data-slot="harness-accounts">
        <For each={ordered()}>
          {(row, index) => (
            <li
              data-harness-id={row.harnessId}
              data-default={index() === 0 || undefined}
              data-drop-target={over() === row.harnessId || undefined}
              class="flex flex-col data-[drop-target]:bg-muted/60"
              onDragOver={(event) => {
                if (dragging() === undefined || dragging() === row.harnessId) return
                event.preventDefault()
                setOver(row.harnessId)
              }}
              onDragLeave={() => setOver(undefined)}
              onDrop={(event) => {
                event.preventDefault()
                const id = dragging()
                setDragging(undefined)
                setOver(undefined)
                if (id === undefined || id === row.harnessId) return
                store().move(id, row.harnessId)
                announce(id)
              }}
            >
              <div class="flex flex-wrap items-center gap-3 p-3 sm:flex-nowrap">
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tooltip="Drag to reorder"
                  draggable="true"
                  data-harness-handle={row.harnessId}
                  aria-label={`Reorder ${row.displayName}`}
                  aria-description="Drag, or press the up and down arrow keys to move."
                  class="shrink-0 cursor-grab active:cursor-grabbing"
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowUp') {
                      event.preventDefault()
                      nudge(row.harnessId, -1)
                    } else if (event.key === 'ArrowDown') {
                      event.preventDefault()
                      nudge(row.harnessId, 1)
                    }
                  }}
                  onDragStart={(event) => {
                    setDragging(row.harnessId)
                    event.dataTransfer?.setData('text/plain', row.harnessId)
                    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragEnd={() => {
                    setDragging(undefined)
                    setOver(undefined)
                  }}
                >
                  <GripVertical class="size-4" aria-hidden="true" />
                </ActionButton>
                <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                  <HarnessMark harnessId={row.harnessId} name={row.displayName} class="size-4" />
                </span>
                <div class="flex min-w-0 flex-1 items-center gap-2">
                  <span class="truncate text-sm font-medium">{row.displayName}</span>
                  <Show when={row.version}>
                    {(version) => (
                      <span
                        class="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
                        data-harness-version={row.harnessId}
                        title={
                          row.outdated === false ? `${version()} is the newest version` : undefined
                        }
                      >
                        {version()}
                      </span>
                    )}
                  </Show>
                  <Show when={index() === 0}>
                    <Badge variant="secondary">Default</Badge>
                  </Show>
                </div>
                <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  <Show when={props.onUpdate && row.update && row.outdated !== false}>
                    <Show
                      when={row.outdated}
                      fallback={
                        // The newest version is unknown (no registry lists it): the harness's own
                        // updater decides whether there is anything to do.
                        <ActionButton
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          tooltip={`Update · ${row.update!.command}`}
                          aria-label={`Update ${row.displayName}`}
                          data-harness-update={row.harnessId}
                          disabled={props.busy}
                          onClick={() => props.onUpdate?.(row)}
                        >
                          <Show
                            when={props.updating === row.harnessId}
                            fallback={<RefreshCw aria-hidden="true" />}
                          >
                            <Spinner aria-hidden="true" />
                          </Show>
                        </ActionButton>
                      }
                    >
                      <ActionButton
                        type="button"
                        size="sm"
                        variant="outline"
                        tooltip={`${row.version} → ${row.latestVersion} · ${row.update!.command}`}
                        aria-label={`Update ${row.displayName} to ${row.latestVersion}`}
                        data-harness-update={row.harnessId}
                        disabled={props.busy}
                        onClick={() => props.onUpdate?.(row)}
                      >
                        <Show
                          when={props.updating === row.harnessId}
                          fallback={<RefreshCw aria-hidden="true" />}
                        >
                          <Spinner aria-hidden="true" />
                        </Show>
                        Update
                      </ActionButton>
                    </Show>
                  </Show>
                  <Show when={index() > 0}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Make ${row.displayName} the default`}
                      onClick={() => {
                        store().makeDefault(row.harnessId)
                        announce(row.harnessId)
                      }}
                    >
                      Make default
                    </Button>
                  </Show>
                  {/* A harness that signs in by itself takes no account from Adea. */}
                  <Show when={row.accountFamily}>
                    <NativeSelect
                      aria-label={`Account for ${row.displayName}`}
                      value={row.value}
                      disabled={props.busy}
                      options={row.options}
                      onChange={(event) => props.onBind(row, event.currentTarget.value)}
                    />
                    <ActionButton
                      type="button"
                      size="icon-sm"
                      variant="outline"
                      tooltip="Add an account"
                      aria-label={`Add an account for ${row.displayName}`}
                      disabled={props.busy}
                      onClick={() => props.onAddAccount(row)}
                    >
                      <Plus aria-hidden="true" />
                    </ActionButton>
                  </Show>
                </div>
              </div>
              {props.addForm?.(row)}
            </li>
          )}
        </For>
      </ul>
      <div class="visually-hidden" role="status" aria-live="polite">
        {announcement()}
      </div>
    </>
  )
}

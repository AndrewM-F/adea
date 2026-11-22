// The harnesses installed on this machine, in the order the person set: the top one starts new
// sessions. Drag a row, or focus its handle and use the arrow keys, to reorder; "Make default"
// lifts a row to the top. Each row shows the installed version and, only when a newer one is
// published, a green "Update to <version>" button. Which API key a provider uses is chosen under Providers, not per harness.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { CircleArrowUp, GripVertical } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'

import type { HarnessAccountRow } from './connections-model'
import { HarnessMark } from './harness-mark'
import { harnessOrder, sortByHarnessOrder, type HarnessOrderStore } from './harness-order'

// A row that moves can leave the panel's scrollport: moving the last row to the
// top while the panel is scrolled down leaves it clipped under the sticky
// header. Keep the moved row in view once the order has painted, so it is where
// the person (or the next pointer gesture) sees it.
function revealHarnessRow(id: string) {
  document.querySelector<HTMLElement>(`[data-harness-id="${id}"]`)?.scrollIntoView({
    block: 'nearest',
  })
}

export function HarnessAccountsList(props: {
  rows: readonly HarnessAccountRow[]
  busy: boolean
  /** The harness whose update is running, if any. */
  updating?: string
  /** Runs the row's update command. Absent on a host that cannot update. */
  onUpdate?: (row: HarnessAccountRow) => void
  /** Overrides the device's shared order (tests). */
  order?: HarnessOrderStore
}) {
  const store = () => props.order ?? harnessOrder
  const ordered = () => sortByHarnessOrder(props.rows, (row) => row.harnessId, store().order())
  const [dragging, setDragging] = createSignal<string>()
  const [over, setOver] = createSignal<string>()
  const [announcement, setAnnouncement] = createSignal('')

  // Announces the place a move gives a row. The order read back right after the move is still the
  // old one (a read sees a write only after the flush), so the new place is worked out from the
  // order before the move: the moved row lands just before `before`, or last without one.
  const announce = (list: readonly HarnessAccountRow[], id: string, before: string | undefined) => {
    const row = list.find((candidate) => candidate.harnessId === id)
    if (!row) return
    const rest = list.filter((candidate) => candidate.harnessId !== id)
    const at =
      before === undefined ? -1 : rest.findIndex((candidate) => candidate.harnessId === before)
    const index = at === -1 ? rest.length : at
    setAnnouncement(
      `${row.displayName} moved to position ${index + 1} of ${list.length}${index === 0 ? ', now the default' : ''}.`
    )
  }
  // Moves among the rows on screen: a harness that is not installed here never takes a place.
  const nudge = (id: string, direction: -1 | 1) => {
    const list = ordered()
    const index = list.findIndex((row) => row.harnessId === id)
    const target = index + direction
    if (index === -1 || target < 0 || target >= list.length) return
    const before = direction === -1 ? list[target]!.harnessId : list[target + 1]?.harnessId
    store().move(id, before)
    announce(list, id, before)
    queueMicrotask(() => {
      document.querySelector<HTMLElement>(`[data-harness-handle="${id}"]`)?.focus()
      revealHarnessRow(id)
    })
  }

  return (
    <>
      <ul class="divide-y divide-border" aria-label="Harnesses" data-slot="harness-accounts">
        <For each={ordered()}>
          {(row, index) => (
            <li
              data-harness-id={row.harnessId}
              data-default={index() === 0 ? 'true' : undefined}
              data-drop-target={over() === row.harnessId ? 'true' : undefined}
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
                const list = ordered()
                store().move(id, row.harnessId)
                announce(list, id, row.harnessId)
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
                  {/* Only an install with a newer published version offers an update: an up-to-date
                      one, or one whose newest version is unknown, shows nothing here. */}
                  <Show when={props.onUpdate && row.update && row.outdated === true}>
                    <ActionButton
                      type="button"
                      size="sm"
                      variant="success"
                      tooltip={`${row.version} → ${row.latestVersion} · ${row.update!.command}`}
                      aria-label={`Update ${row.displayName} to ${row.latestVersion}`}
                      data-harness-update={row.harnessId}
                      disabled={props.busy}
                      onClick={() => props.onUpdate?.(row)}
                    >
                      <Show
                        when={props.updating === row.harnessId}
                        fallback={<CircleArrowUp aria-hidden="true" />}
                      >
                        <Spinner label={false} />
                      </Show>
                      Update to {row.latestVersion}
                    </ActionButton>
                  </Show>
                  <Show when={index() > 0}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Make ${row.displayName} the default`}
                      onClick={() => {
                        const list = ordered()
                        store().makeDefault(row.harnessId)
                        announce(list, row.harnessId, list[0]?.harnessId)
                        queueMicrotask(() => revealHarnessRow(row.harnessId))
                      }}
                    >
                      Make default
                    </Button>
                  </Show>
                </div>
              </div>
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

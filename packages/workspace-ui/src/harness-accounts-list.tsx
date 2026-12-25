// The harnesses installed on this machine, in the order the person set: the top one starts new
// sessions. Drag a row, or focus its handle and use the arrow keys, to reorder; "Make default"
// lifts a row to the top. Each row shows the installed version and, once a newer version is
// published and its install source names an update command, a green "Update to <version>" button.
// With no newest version known there is no button: one with no target cannot say whether it would
// do anything. Which API key a provider uses is chosen under Providers, not per harness.
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { CircleArrowUp, GripVertical } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'

import type { HarnessAccountRow } from './connections-model'
import { HarnessMark } from './harness-mark'
import { harnessOrder, sortByHarnessOrder, type HarnessOrderStore } from './harness-order'

const handleOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-harness-handle="${id}"]`)

export function HarnessAccountsList(props: {
  rows: readonly HarnessAccountRow[]
  /** A change that holds every row (a git hosting save). */
  busy: boolean
  /** The harnesses whose update is running: only their rows wait; the others stay usable. */
  updating?: ReadonlySet<string>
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
    queueMicrotask(() => handleOf(id)?.focus())
  }

  return (
    <>
      <ul class="divide-y divide-border" aria-label="Harnesses" data-slot="harness-accounts">
        <For each={ordered()} keyed={(row) => row.harnessId}>
          {(row, index) => (
            <li
              data-harness-id={row().harnessId}
              data-default={index() === 0 ? 'true' : undefined}
              data-drop-target={over() === row().harnessId ? 'true' : undefined}
              class="flex flex-col data-[drop-target]:bg-muted/60"
              onDragOver={(event) => {
                if (dragging() === undefined || dragging() === row().harnessId) return
                event.preventDefault()
                setOver(row().harnessId)
              }}
              onDragLeave={() => setOver(undefined)}
              onDrop={(event) => {
                event.preventDefault()
                const id = dragging()
                setDragging(undefined)
                setOver(undefined)
                if (id === undefined || id === row().harnessId) return
                // The row takes the place it is dropped on: from above, that is after the row there.
                const list = ordered()
                const at = list.findIndex((candidate) => candidate.harnessId === row().harnessId)
                const down = list.findIndex((candidate) => candidate.harnessId === id) < at
                const before = list[down ? at + 1 : at]?.harnessId
                store().move(id, before)
                announce(list, id, before)
              }}
            >
              <div class="flex flex-wrap items-center justify-between gap-3 p-3">
                {/* As wide as the name and version, so controls that do not fit beside them move
                    under them instead of covering them. */}
                <div class="flex min-w-0 flex-auto items-center gap-3">
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip="Drag to reorder"
                    draggable="true"
                    data-harness-handle={row().harnessId}
                    aria-label={`Reorder ${row().displayName}`}
                    aria-description="Drag, or press the up and down arrow keys to move."
                    class="shrink-0 cursor-grab active:cursor-grabbing"
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowUp') {
                        event.preventDefault()
                        nudge(row().harnessId, -1)
                      } else if (event.key === 'ArrowDown') {
                        event.preventDefault()
                        nudge(row().harnessId, 1)
                      }
                    }}
                    onDragStart={(event) => {
                      setDragging(row().harnessId)
                      event.dataTransfer?.setData('text/plain', row().harnessId)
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
                    <HarnessMark
                      harnessId={row().harnessId}
                      name={row().displayName}
                      class="size-4"
                    />
                  </span>
                  <div class="flex min-w-0 flex-auto items-center gap-2">
                    <span
                      class="max-w-full shrink-0 truncate text-sm font-medium"
                      title={row().displayName}
                    >
                      {row().displayName}
                    </span>
                    <Show when={row().version}>
                      {(version) => (
                        <span
                          class="min-w-0 truncate font-mono text-xs text-muted-foreground tabular-nums"
                          data-harness-version={row().harnessId}
                          title={
                            row().outdated === false
                              ? `${version()} is the newest version`
                              : undefined
                          }
                        >
                          {version()}
                        </span>
                      )}
                    </Show>
                  </div>
                </div>
                <div class="ms-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
                  {/* Only an install with a newer published version offers "Update to <version>".
                      An up-to-date install, or one whose newest version is unknown, shows
                      nothing here. */}
                  <Show
                    when={props.onUpdate && row().update && row().latestVersion && row().outdated}
                  >
                    <ActionButton
                      type="button"
                      size="sm"
                      variant="outline"
                      tooltip={`${row().version} → ${row().latestVersion} · ${row().update?.command}`}
                      aria-label={`Update ${row().displayName} to ${row().latestVersion}`}
                      data-harness-update={row().harnessId}
                      disabled={props.busy || props.updating?.has(row().harnessId) === true}
                      aria-busy={props.updating?.has(row().harnessId) ? 'true' : undefined}
                      onClick={() => props.onUpdate?.(row())}
                    >
                      <Show
                        when={props.updating?.has(row().harnessId)}
                        fallback={<CircleArrowUp aria-hidden="true" />}
                      >
                        <Spinner size="inline" label={false} />
                      </Show>
                      Update to {row().latestVersion}
                    </ActionButton>
                  </Show>
                  {/* One cell width on every row (wider only for larger text): the default's tag stands where the other rows
                      have Make default, so the update buttons line up in one column. */}
                  <div class="flex min-w-28 shrink-0 justify-center" data-harness-default-cell="">
                    <Show when={index() > 0} fallback={<Badge variant="secondary">Default</Badge>}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Make ${row().displayName} the default`}
                        onClick={() => {
                          const list = ordered()
                          store().makeDefault(row().harnessId)
                          announce(list, row().harnessId, list[0]?.harnessId)
                          // The default has no Make default button; its row keeps the focus.
                          focusWhenDrawn(() => handleOf(row().harnessId))
                        }}
                      >
                        Make default
                      </Button>
                    </Show>
                  </div>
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

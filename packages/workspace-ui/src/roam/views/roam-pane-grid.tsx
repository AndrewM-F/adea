// Roam views side by side: open, pin, split, move, close and reopen. The arrangement is one
// person's, kept on this device; the views in it are the workspace's. The address bar stays the
// host's: this reports the focused view and follows the address it is given, so Back and links go
// through the app's one router. A narrow window shows one view at a time behind a strip of tabs.
import { notifyError, notifySuccess, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import {
  ariaKeyshortcuts,
  chordCaps,
  chordOfEvent,
  eventMatchesChord,
  shortcutEntry,
} from '@adea-ai/dev-view/shortcuts'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamAddress, RoamViewOps } from '@adea-ai/types/roam/views'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  closePane,
  countLeaves,
  focusPane,
  listLeaves,
  movePane,
  neighborLeaf,
  resizeSplit,
  SplitLayout,
  swapPanes,
  undoClosePane,
} from '@adea-ai/ui/components/layout/split-layout'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Columns2, Link, Pin, PinOff, Plus, Rows2, X } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For, onSettled, Show, untrack, type Accessor } from 'solid-js'

import { keepFocus } from '../keep-place'
import { sameAddress } from './address'
import {
  decodeLayout,
  emptyPane,
  encodeLayout,
  focusedPane,
  isFull,
  layoutKey,
  newLayout,
  openAddress,
  splitBeside,
  updatePane,
  type RoamLayout,
  type RoamPane,
  type SplitDirection,
} from './layout'
import { RoamPaneView, RoamViewPicker, type RenderRoamView } from './roam-pane'

/** Below this width two panes side by side are too narrow to read. */
const NARROW_PX = 640
const NO_ROOM = 'Close or unpin a pane to open another view.'

export type RoamPaneGridProps = Readonly<{
  roam: RoamConnection<RoamViewOps>
  /** Whose arrangement this is. */
  person: string
  /** The place whose views are listed, and whose arrangement this is. */
  workspace: string
  /** The view the app's address names. */
  address?: RoamAddress | undefined
  /** Another view has focus. `replace` when it is no step for Back to return from. */
  onNavigate: (address: RoamAddress | undefined, options: Readonly<{ replace: boolean }>) => void
  /** Whether `render` has a view for this kind. Roam also lists its own settings as things. */
  canShow?: (kind: string) => boolean
  render: RenderRoamView
  /** The full link to a view, for Copy link. */
  linkTo?: (address: RoamAddress) => string
  storage?: Pick<Storage, 'getItem' | 'setItem'>
}>

/** Remounted for another person or workspace, so one arrangement never shows in another. */
export function RoamPaneGrid(props: RoamPaneGridProps) {
  return (
    <Show when={layoutKey(props.person, props.workspace)} keyed>
      {(key) => <PaneGrid {...props} storageKey={key} />}
    </Show>
  )
}

function deviceStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function PaneGrid(props: RoamPaneGridProps & Readonly<{ storageKey: string }>) {
  const storage = untrack(() => props.storage) ?? deviceStorage()
  const storageKey = untrack(() => props.storageKey)
  const read = () => {
    try {
      return decodeLayout(storage?.getItem(storageKey) ?? null)
    } catch {
      return undefined
    }
  }
  const [layout, setLayout] = createSignal<RoamLayout>(read() ?? newLayout())
  const [names, setNames] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [narrow, setNarrow] = createSignal(false)
  let root: HTMLDivElement | undefined

  createEffect(layout, (current) => {
    try {
      storage?.setItem(storageKey, encodeLayout(current))
    } catch {
      // The arrangement still holds until the window closes.
    }
  })
  onSettled(() => {
    if (!root) return
    const measure = () => setNarrow(root!.clientWidth > 0 && root!.clientWidth < NARROW_PX)
    measure()
    const resizes = new ResizeObserver(measure)
    resizes.observe(root)
    return () => resizes.disconnect()
  })

  const panes = () => listLeaves(layout().center)
  const pane = (id: string) => panes().find((candidate) => candidate.id === id)
  const nameOf = (leaf: RoamPane) =>
    leaf.address === null ? 'Open a view' : (names().get(leaf.id) ?? 'View')

  /**
   * Shows `next`, and tells the host when the focused view is another one. An empty pane is no
   * view: the address stays on the last one, so Back returns to it, until none is left.
   */
  const commit = (next: RoamLayout, replace: boolean) => {
    const { address } = focusedPane(next)
    setLayout(next)
    if (!address && listLeaves(next.center).some((leaf) => leaf.address)) return
    if (!sameAddress(props.address, address)) props.onNavigate(address ?? undefined, { replace })
  }
  const focusRegion = (id: string) =>
    requestAnimationFrame(() =>
      root?.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)?.focus({ preventScroll: true })
    )

  // The app's address leads: a link, Back or Forward opens its view, or focuses it where it is.
  createEffect(
    () => props.address,
    (address) => {
      const current = untrack(layout)
      const { address: shown } = focusedPane(current)
      if (!address) {
        // Opened without a view: the arrangement kept from last time names it.
        if (shown) props.onNavigate(shown, { replace: true })
        return
      }
      if (sameAddress(shown, address)) return
      const next = openAddress(current, address)
      if (next) setLayout(next)
      else notifyWarning(NO_ROOM, { key: 'roam-pane-room' })
    }
  )

  const focus = (id: string) => commit(focusPane(layout(), id), true)
  const split = (id: string, direction: SplitDirection) => {
    const next = splitBeside(layout(), id, direction)
    if (!next) {
      notifyWarning('Close a pane to split this one.', { key: 'roam-pane-room' })
      return
    }
    commit(next, true)
    focusRegion(next.focusedLeafId)
  }
  const close = (id: string) => {
    const next = closePane(layout(), id, () => emptyPane())
    commit(next, true)
    focusRegion(next.focusedLeafId)
  }
  const reopen = () => {
    const next = undoClosePane(layout())
    if (next === layout()) return
    commit(next, true)
    focusRegion(next.focusedLeafId)
  }
  const step = (id: string, by: 1 | -1) => {
    const all = panes()
    const at = all.findIndex((candidate) => candidate.id === id)
    const next = all[(at + by + all.length) % all.length]
    if (!next || next.id === id) return
    focus(next.id)
    focusRegion(next.id)
  }
  const shift = (id: string, by: 1 | -1) => {
    const other = neighborLeaf(layout(), id, by)
    if (!other) return
    commit(focusPane(swapPanes(layout(), id, other.id), id), true)
    focusRegion(id)
  }
  const pick = (id: string, address: RoamAddress) => {
    const shown = panes().find((candidate) => sameAddress(candidate.address, address))
    const next = shown
      ? focusPane(layout(), shown.id)
      : focusPane(
          updatePane(layout(), id, (current) => ({ ...current, address })),
          id
        )
    commit(next, false)
    focusRegion(next.focusedLeafId)
  }
  const clear = (id: string) =>
    commit(
      updatePane(layout(), id, (current) => ({ ...current, address: null, pinned: false })),
      true
    )
  const togglePin = (id: string) =>
    setLayout(updatePane(layout(), id, (current) => ({ ...current, pinned: !current.pinned })))
  const copyLink = async (address: RoamAddress) => {
    try {
      await navigator.clipboard.writeText(props.linkTo!(address))
      notifySuccess('Link copied', { key: 'roam-pane-link' })
    } catch {
      notifyError('The link could not be copied.', { key: 'roam-pane-link' })
    }
  }

  // The same registry entries as the other pane grid, so the keys, their changes in Settings and
  // the Help Center all speak of one command.
  const commands: readonly (readonly [string, (id: string) => void])[] = [
    ['dev.split-right', (id) => split(id, 'row')],
    ['dev.split-down', (id) => split(id, 'column')],
    ['dev.close-pane', close],
    ['dev.reopen-pane', reopen],
    ['dev.pane-previous', (id) => step(id, -1)],
    ['dev.pane-next', (id) => step(id, 1)],
    ['dev.pane-move-left', (id) => shift(id, -1)],
    ['dev.pane-move-right', (id) => shift(id, 1)],
  ]
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || chordOfEvent(event).key === '') return
    const command = commands.find(([id]) => eventMatchesChord(event, shortcutEntry(id).chord))
    if (!command) return
    event.preventDefault()
    event.stopPropagation()
    command[1](layout().focusedLeafId)
  }

  const Action = (action: {
    title: string
    leaf: RoamPane
    shortcut?: string
    pressed?: boolean
    disabled?: boolean
    onClick: () => void
    children: JSX.Element
  }) => (
    <ActionButton
      type="button"
      variant={action.pressed ? 'subtle' : 'ghost'}
      size="icon-xs"
      tooltip={action.title}
      tooltipShortcut={
        action.shortcut && !action.disabled
          ? chordCaps(action.shortcut, platformModifierKey())
          : undefined
      }
      aria-label={`${action.title}: ${nameOf(action.leaf)}`}
      aria-keyshortcuts={action.shortcut ? ariaKeyshortcuts(action.shortcut) : undefined}
      aria-pressed={action.pressed === undefined ? undefined : action.pressed ? 'true' : 'false'}
      disabled={action.disabled}
      onClick={() => action.onClick()}
    >
      {action.children}
    </ActionButton>
  )
  const PaneActions = (own: { leaf: Accessor<RoamPane>; splits: boolean }) => (
    <span
      class="flex shrink-0 items-center gap-1"
      role="group"
      aria-label={`${nameOf(own.leaf())} pane actions`}
    >
      <Show when={own.leaf().address}>
        {(address) => (
          <>
            <Show when={props.linkTo}>
              <Action title="Copy link" leaf={own.leaf()} onClick={() => void copyLink(address())}>
                <Link />
              </Action>
            </Show>
            <Action
              title={own.leaf().pinned ? 'Unpin' : 'Pin'}
              leaf={own.leaf()}
              pressed={own.leaf().pinned}
              onClick={() => togglePin(own.leaf().id)}
            >
              {own.leaf().pinned ? <PinOff /> : <Pin />}
            </Action>
          </>
        )}
      </Show>
      <Show when={own.splits}>
        <Action
          title="Split Right"
          shortcut="dev.split-right"
          leaf={own.leaf()}
          disabled={isFull(layout())}
          onClick={() => split(own.leaf().id, 'row')}
        >
          <Columns2 />
        </Action>
        <Action
          title="Split Down"
          shortcut="dev.split-down"
          leaf={own.leaf()}
          disabled={isFull(layout())}
          onClick={() => split(own.leaf().id, 'column')}
        >
          <Rows2 />
        </Action>
      </Show>
      <Show when={countLeaves(layout().center) > 1 || own.leaf().address}>
        <Action
          title="Close Pane"
          shortcut="dev.close-pane"
          leaf={own.leaf()}
          onClick={() => close(own.leaf().id)}
        >
          <X />
        </Action>
      </Show>
    </span>
  )
  const Content = (own: { leaf: Accessor<RoamPane> }) => (
    <Show
      when={own.leaf().address}
      fallback={
        <RoamViewPicker
          roam={props.roam}
          workspace={props.workspace}
          canShow={props.canShow}
          onPick={(address) => pick(own.leaf().id, address)}
        />
      }
    >
      {(address) => (
        <RoamPaneView
          roam={props.roam}
          address={address()}
          render={props.render}
          onName={(name) =>
            setNames((current) => {
              const next = new Map(current)
              if (name === undefined) next.delete(own.leaf().id)
              else next.set(own.leaf().id, name)
              return next
            })
          }
          onBack={() => clear(own.leaf().id)}
          onClose={() => close(own.leaf().id)}
        />
      )}
    </Show>
  )

  return (
    <div
      ref={(element) => {
        root = element
        keepFocus(element)
      }}
      class="size-full min-h-0 min-w-0"
      data-roam-panes={narrow() ? 'tabs' : 'split'}
      onKeyDown={onKeyDown}
    >
      <Show
        when={narrow()}
        fallback={
          <SplitLayout
            state={layout()}
            label="Views"
            labelForLeaf={nameOf}
            labelForSeparator={() => 'Resize views'}
            paneTabIndex={0}
            renderPaneLabel={(leaf) => (
              <span class="truncate" title={nameOf(leaf())}>
                {nameOf(leaf())}
              </span>
            )}
            renderPaneActions={(leaf) => <PaneActions leaf={leaf} splits />}
            renderLeaf={(leaf) => <Content leaf={leaf} />}
            onFocus={focus}
            onResize={(id, ratio) => setLayout(resizeSplit(layout(), id, ratio))}
            onMove={
              countLeaves(layout().center) > 1
                ? (id, target, intent) =>
                    commit(
                      movePane(
                        layout(),
                        id,
                        target,
                        intent.placement,
                        intent.direction,
                        crypto.randomUUID()
                      ),
                      true
                    )
                : undefined
            }
          />
        }
      >
        <Tabs class="size-full" value={layout().focusedLeafId} onChange={focus}>
          <div class="flex min-w-0 items-center gap-1 pe-2">
            <TabsList scrollable class="min-w-0 flex-1" aria-label="Views">
              <For each={panes().map(({ id }) => id)}>
                {(id) => (
                  <TabsTrigger value={id}>
                    <span
                      class="max-w-40 truncate"
                      title={nameOf(pane(id) ?? focusedPane(layout()))}
                    >
                      {nameOf(pane(id) ?? focusedPane(layout()))}
                    </span>
                  </TabsTrigger>
                )}
              </For>
            </TabsList>
            <PaneActions leaf={() => focusedPane(layout())} splits={false} />
            <Action
              title="Open Another View"
              leaf={focusedPane(layout())}
              disabled={isFull(layout())}
              onClick={() => split(layout().focusedLeafId, 'row')}
            >
              <Plus />
            </Action>
          </div>
          <For each={panes().map(({ id }) => id)}>
            {(id) => (
              <TabsContent
                value={id}
                forceMount
                data-pane-id={id}
                tabindex={-1}
                class="overflow-auto"
              >
                <Content leaf={() => pane(id) ?? focusedPane(layout())} />
              </TabsContent>
            )}
          </For>
        </Tabs>
      </Show>
    </div>
  )
}

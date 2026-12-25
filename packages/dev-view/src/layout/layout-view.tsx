import type { PaneLeaf } from '@adea-ai/types/dev-runtime'
import { SplitLayout } from '@adea-ai/ui/components/layout/split-layout'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import type { Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Files, Pencil, Terminal } from '@lucide/solid'
import { Show, createMemo } from 'solid-js'

import { HarnessMark } from '../harness-mark'
import type { CliAgent } from '../terminal/agents'
import { countLeaves, paneTitle, type DevLayoutState } from './operations'
import { FloatingPane } from './floating-pane'
import { PaneActions } from './pane-actions'

export type DevLayoutViewProps = Readonly<{
  state: DevLayoutState
  unavailable: boolean
  /** #399: renders the central editor leaf when a file is open; when it
   *  returns undefined (or is omitted) the placeholder stays. */
  renderEditorLeaf?(leaf: PaneLeaf): JSX.Element | undefined
  /** Renders an attached terminal when an authenticated stream is available. */
  renderTerminalLeaf?(leaf: PaneLeaf): JSX.Element | undefined
  /** With pane actions, Close Pane is one of them and the shared header's own close drops out. */
  onClose(leafId: string): string
  /** The buttons at the top right of each pane (see `PaneActions`). */
  paneActions?: DevPaneActionHandlers
  /** The pane floated over the others; it is not in `state`'s tree while it floats. */
  floating?: PaneLeaf | undefined
  onFocus(leafId: string): void
  /** Asks for a new name for a terminal pane (double-click its title, or Rename pane). */
  onRenamePane?(leafId: string): void
  /** A dimmed word after the pane's title: the shell a terminal pane runs (zsh, bash…). */
  paneDetail?(leaf: PaneLeaf): string | undefined
  /**
   * The CLI agent a terminal pane runs (Pi, Claude Code…): the pane's title shows its mark and
   * name in place of the terminal's, and the shell's name drops out.
   */
  paneAgent?(leaf: PaneLeaf): CliAgent | undefined
  /**
   * Whether the agent in this pane waits for the person and they have not looked yet: the app's
   * dot over the agent's mark, the same one its session tab shows. Focusing the pane clears both.
   */
  paneNeedsYou?(leaf: PaneLeaf): boolean
  onResize(splitId: string, ratio: number): void
  onMoveTo(
    leafId: string,
    targetLeafId: string,
    placement: 'before' | 'after',
    direction: 'row' | 'column'
  ): void
}>

/** What the pane actions read and do; the workspace owns float, zoom and the layout. */
export type DevPaneActionHandlers = Readonly<{
  floatingLeafId: Accessor<string | undefined>
  zoomedLeafId: Accessor<string | undefined>
  canFloat: Accessor<boolean>
  canZoom: Accessor<boolean>
  canSplit: Accessor<boolean>
  split(leafId: string, direction: 'row' | 'column'): void
  float(leafId: string): void
  zoom(leafId: string): void
  /** False for a pane with no close (a session's last terminal); absent means every pane closes. */
  canClose?(leafId: string): boolean
  close(leafId: string): void
  /**
   * The agent pane's Chat UI / Agent TUI switch: what the pane shows now, for the pane of a session
   * whose agent can show either. Undefined for every other pane.
   */
  agentSurface?(leafId: string): 'chat' | 'terminal' | undefined
  toggleAgentSurface?(leafId: string): void
}>

/** Domain content only; shared UI owns stable pane owners, drag, separators and focus return. */
function PaneContent(props: {
  leaf: Accessor<PaneLeaf>
  unavailable: boolean
  renderEditorLeaf?: DevLayoutViewProps['renderEditorLeaf']
  renderTerminalLeaf?: DevLayoutViewProps['renderTerminalLeaf']
}) {
  // Payload updates are reactive, but a new structural leaf object must not
  // recreate a mounted domain renderer when its actual resource is unchanged.
  // A different leaf id is a different pane, though: closing the last terminal
  // swaps in a placeholder leaf with the same pane and no resource, and the
  // renderer has to see it to show the closed state.
  const content = createMemo(() => props.leaf(), {
    equals: (previous, next) =>
      previous.id === next.id &&
      previous.pane === next.pane &&
      previous.resourceId === next.resourceId,
  })
  return (
    <Show
      when={content().pane === 'terminal'}
      fallback={
        props.renderEditorLeaf?.(content()) ?? (
          <PanePlaceholder terminal={false} unavailable={props.unavailable} />
        )
      }
    >
      {props.renderTerminalLeaf?.(content()) ?? (
        <PanePlaceholder terminal unavailable={props.unavailable} />
      )}
    </Show>
  )
}

/** The app supplies domain guidance; shared Empty owns the presentation. */
function PanePlaceholder(props: { terminal: boolean; unavailable: boolean }) {
  return (
    <Empty>
      <EmptyHeader class="w-full min-w-0">
        <EmptyTitle role="heading" aria-level={2} class="max-w-full">
          <span class="block truncate">
            {props.terminal
              ? props.unavailable
                ? 'Terminal unavailable'
                : 'Open a terminal'
              : 'Choose a file to edit'}
          </span>
        </EmptyTitle>
        <EmptyDescription>
          {props.terminal
            ? props.unavailable
              ? 'Connect an available runtime to use terminals.'
              : 'Open a terminal in the selected session.'
            : 'Select a file from the Files panel.'}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

export const paneName = (leaf: PaneLeaf) => (leaf.pane !== 'terminal' ? 'Editor' : 'Terminal')

/** What a pane's header shows, in words: its title, its shell or window title, and its wait. */
function paneHeaderText(leaf: PaneLeaf, props: DevLayoutViewProps): string {
  const agent = leaf.pane === 'terminal' ? props.paneAgent?.(leaf) : undefined
  return [
    leaf.title ?? agent?.name ?? paneTitle(leaf),
    agent && props.paneNeedsYou?.(leaf) ? 'Needs you' : undefined,
    props.paneDetail?.(leaf),
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * The name of a pane's region. Split panes are told apart by what a person called them or by the
 * agent they run; a plain terminal is just "terminal pane".
 */
function paneRegionName(leaf: PaneLeaf, props: DevLayoutViewProps): string {
  const kind = `${paneName(leaf).toLowerCase()} pane`
  const agent = leaf.pane === 'terminal' ? props.paneAgent?.(leaf) : undefined
  const title = leaf.title ?? agent?.name
  return title ? `${title}, ${kind}` : kind
}

function paneLabel(
  leaf: Accessor<PaneLeaf>,
  onRename?: (leafId: string) => void,
  detail?: (leaf: PaneLeaf) => string | undefined,
  agentOf?: (leaf: PaneLeaf) => CliAgent | undefined,
  needsYou?: (leaf: PaneLeaf) => boolean
) {
  const agent = () => (leaf().pane === 'terminal' ? agentOf?.(leaf()) : undefined)
  // A pane the person named keeps its name; otherwise an agent's pane is named for the agent.
  const title = () => leaf().title ?? agent()?.name ?? paneTitle(leaf())
  const waiting = () => agent() !== undefined && needsYou?.(leaf()) === true
  const label = (
    <span
      class="dev-center-pane-label"
      title={agent() && detail?.(leaf()) ? `${title()} · ${detail(leaf())}` : title()}
      data-pane-agent={agent()?.id}
    >
      <Show when={leaf().pane === 'terminal'} fallback={<Files aria-hidden="true" />}>
        <Show when={agent()} fallback={<Terminal aria-hidden="true" />}>
          {(running) => (
            <span class="dev-center-pane-mark" data-pane-needs-you={waiting() ? '' : undefined}>
              <HarnessMark harnessId={running().id} name={running().name} />
              <Show when={waiting()}>
                <DotBadge
                  data-slot="pane-needs-you-dot"
                  placement="corner"
                  class="-end-0.5 -top-0.5"
                />
              </Show>
            </span>
          )}
        </Show>
      </Show>
      <span class="truncate">{title()}</span>
      <Show when={waiting()}>
        <span class="sr-only">Needs you</span>
      </Show>
      {/* Beside a shell, its name (zsh); beside an app, what its window title shows (main.ts). */}
      <Show when={detail?.(leaf())}>
        {(text) => (
          <span
            class="dev-center-pane-detail"
            {...(agent() ? { 'data-pane-window-title': '' } : { 'data-pane-shell': '' })}
          >
            {text()}
          </span>
        )}
      </Show>
    </span>
  )
  // A terminal pane is renamed like a tab: double-click its title, or Rename pane in its menu.
  if (!onRename || leaf().pane !== 'terminal') return label
  return (
    <ContextMenu>
      <ContextMenuTrigger
        class="contents"
        data-pane-rename=""
        onDblClick={(event: MouseEvent) => {
          event.preventDefault()
          onRename(leaf().id)
        }}
      >
        {label}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onRename(leaf().id)}>
          <Pencil aria-hidden="true" />
          Rename pane
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function DevLayoutView(props: DevLayoutViewProps) {
  const actionsFor = (leaf: Accessor<PaneLeaf>) => {
    const actions = props.paneActions!
    return (
      <PaneActions
        paneName={paneName(leaf()).toLowerCase()}
        floating={actions.floatingLeafId() === leaf().id}
        zoomed={actions.zoomedLeafId() === leaf().id}
        canFloat={actions.canFloat()}
        canZoom={actions.canZoom()}
        canSplit={actions.canSplit()}
        canClose={actions.canClose?.(leaf().id) ?? true}
        agentSurface={actions.agentSurface?.(leaf().id)}
        onToggleAgentSurface={() => actions.toggleAgentSurface?.(leaf().id)}
        onSplit={(direction) => actions.split(leaf().id, direction)}
        onFloat={() => actions.float(leaf().id)}
        onZoom={() => actions.zoom(leaf().id)}
        onClose={() => actions.close(leaf().id)}
      />
    )
  }
  // Moving a pane needs a target leaf; with a single leaf the shared drag is
  // already a no-op, so the drag affordance (grip icon, draggable, grab
  // cursor) drops out by not forwarding onMove until a second pane exists.
  // SplitLayout reads this prop reactively, so the grip returns live when an
  // editor split appears.
  return (
    <>
      <SplitLayout
        state={props.state}
        label="Developer center panes"
        labelForLeaf={(leaf) => paneRegionName(leaf, props)}
        labelForSeparator={() => 'Resize workspace panes'}
        paneTabIndex={0}
        renderPaneLabel={(leaf) =>
          paneLabel(leaf, props.onRenamePane, props.paneDetail, props.paneAgent, props.paneNeedsYou)
        }
        renderLeaf={(leaf) => (
          <PaneContent
            leaf={leaf}
            unavailable={props.unavailable}
            renderEditorLeaf={props.renderEditorLeaf}
            renderTerminalLeaf={props.renderTerminalLeaf}
          />
        )}
        {...(props.paneActions ? { renderPaneActions: actionsFor } : { onClose: props.onClose })}
        onFocus={props.onFocus}
        onResize={props.onResize}
        onMove={
          countLeaves(props.state.center) > 1
            ? (leafId, targetId, intent) =>
                props.onMoveTo(leafId, targetId, intent.placement, intent.direction)
            : undefined
        }
      />
      {/* Keyed by id: another pane floating is another window; this one's payload stays live. */}
      <Show when={props.floating?.id} keyed>
        {(id) => {
          let last = props.floating!
          const leaf = createMemo(() => {
            const current = props.floating
            if (current?.id === id) last = current
            return last
          })
          return (
            <FloatingPane
              leaf={leaf}
              label={paneRegionName(leaf(), props)}
              name={paneHeaderText(leaf(), props)}
              focused={props.state.focusedLeafId === id}
              title={paneLabel(
                leaf,
                props.onRenamePane,
                props.paneDetail,
                props.paneAgent,
                props.paneNeedsYou
              )}
              actions={props.paneActions ? actionsFor(leaf) : undefined}
              onFocus={() => props.onFocus(id)}
            >
              <PaneContent
                leaf={leaf}
                unavailable={props.unavailable}
                renderEditorLeaf={props.renderEditorLeaf}
                renderTerminalLeaf={props.renderTerminalLeaf}
              />
            </FloatingPane>
          )
        }}
      </Show>
    </>
  )
}

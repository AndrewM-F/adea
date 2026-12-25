/*
 * The actions at the top right of every center pane, in this order: Split Right, Split Down,
 * Float Pane, Zoom Pane, Close Pane. Each tooltip names the action and draws its chord as keys.
 * A zoomed pane shows only Restore Pane, pressed in the accent tint the side rail gives its
 * active destination, and Close Pane. The pane of a running agent leads with one more: a single
 * icon that flips it between Chat UI and the agent's own TUI (Appearance › Agent view sets which
 * one sessions open in). A pane too narrow for the row (dev-view.css) keeps its title and folds the
 * others into one menu.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import {
  Columns2,
  Ellipsis,
  Maximize2,
  MessageSquare,
  Minimize2,
  PictureInPicture2,
  Rows2,
  SquareTerminal,
  X,
} from '@lucide/solid'
import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { shortcutAria, shortcutTooltip } from '../shortcut-tooltip'
import { LAST_TERMINAL_CLOSE_HINT } from '../shortcuts'

export type PaneActionsProps = Readonly<{
  /** "terminal" or "editor": names the pane in each button's accessible name. */
  paneName: string
  floating: boolean
  zoomed: boolean
  /** Floating and zooming need another pane to come back to. */
  canFloat: boolean
  canZoom: boolean
  canSplit: boolean
  /** False on a session's last terminal pane: it closes only with the session. */
  canClose?: boolean
  onSplit(direction: 'row' | 'column'): void
  onFloat(): void
  onZoom(): void
  onClose(): void
  /** What an agent pane shows now; undefined hides the Chat UI / Agent TUI switch. */
  agentSurface?: 'chat' | 'terminal' | undefined
  onToggleAgentSurface?(): void
}>

function PaneAction(props: {
  title: string
  label: string
  /** The chord the action answers to; an action with none draws no keys. */
  shortcut?: string
  pressed?: boolean
  disabled?: boolean
  onClick(): void
  children: JSX.Element
}) {
  const caps = () => (props.shortcut === undefined ? undefined : shortcutTooltip(props.shortcut))
  return (
    <ActionButton
      type="button"
      // A pressed action holds the accent's own tint, the side rail's active treatment.
      variant={props.pressed ? 'subtle' : 'ghost'}
      size="icon-sm"
      tooltip={props.title}
      // A disabled action's chord does nothing either, so its tooltip draws no keys.
      tooltipShortcut={props.disabled ? undefined : caps()}
      aria-label={props.label}
      aria-keyshortcuts={props.shortcut === undefined ? undefined : shortcutAria(props.shortcut)}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? 'true' : 'false'}
      disabled={props.disabled}
      data-pane-action={props.shortcut}
      onClick={() => props.onClick()}
    >
      {props.children}
    </ActionButton>
  )
}

/** One action as a row of the narrow pane's menu; it runs once focus has left the menu. */
function PaneMenuItem(props: {
  title: string
  shortcut?: string
  disabled?: boolean
  onSelect(): void
  children: JSX.Element
}) {
  const keys = () =>
    props.shortcut === undefined || props.disabled ? '' : shortcutTooltip(props.shortcut)?.join(' ')
  return (
    <DropdownMenuItem
      disabled={props.disabled}
      shortcut={keys() || undefined}
      onSelectAfterClose={() => props.onSelect()}
    >
      {props.children}
      {props.title}
    </DropdownMenuItem>
  )
}

/** Every action of the row, behind one button: what a pane too narrow for the row shows. */
function PaneActionsMenu(props: PaneActionsProps) {
  return (
    <DropdownMenu placement="bottom-end">
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="More"
        aria-label={`More ${props.paneName} pane actions`}
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <Show when={props.agentSurface}>
          {(surface) => (
            <PaneMenuItem
              title={surface() === 'chat' ? 'Show Agent TUI' : 'Show Chat UI'}
              onSelect={() => props.onToggleAgentSurface?.()}
            >
              {surface() === 'chat' ? (
                <SquareTerminal aria-hidden="true" />
              ) : (
                <MessageSquare aria-hidden="true" />
              )}
            </PaneMenuItem>
          )}
        </Show>
        <PaneMenuItem
          title="Split Right"
          shortcut="dev.split-right"
          disabled={!props.canSplit}
          onSelect={() => props.onSplit('row')}
        >
          <Columns2 aria-hidden="true" />
        </PaneMenuItem>
        <PaneMenuItem
          title="Split Down"
          shortcut="dev.split-down"
          disabled={!props.canSplit}
          onSelect={() => props.onSplit('column')}
        >
          <Rows2 aria-hidden="true" />
        </PaneMenuItem>
        {/* The row shows a floating pane as a pressed button; a menu row has only its words. */}
        <PaneMenuItem
          title={props.floating ? 'Restore Pane' : 'Float Pane'}
          shortcut="dev.float-pane"
          disabled={!props.floating && !props.canFloat}
          onSelect={() => props.onFloat()}
        >
          <PictureInPicture2 aria-hidden="true" />
        </PaneMenuItem>
        <PaneMenuItem
          title="Zoom Pane"
          shortcut="dev.zoom-pane"
          disabled={!props.canZoom}
          onSelect={() => props.onZoom()}
        >
          <Maximize2 aria-hidden="true" />
        </PaneMenuItem>
        <PaneMenuItem
          title="Close Pane"
          shortcut="dev.close-pane"
          disabled={props.canClose === false}
          onSelect={() => props.onClose()}
        >
          <X aria-hidden="true" />
        </PaneMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function PaneActions(props: PaneActionsProps) {
  return (
    <span
      class="dev-pane-actions"
      role="group"
      aria-label={`${props.paneName} pane actions`}
      data-zoomed={props.zoomed ? '' : undefined}
    >
      <span class="dev-pane-actions__row">
        <Show when={props.agentSurface}>
          {(surface) => (
            <PaneAction
              title={surface() === 'chat' ? 'Show Agent TUI' : 'Show Chat UI'}
              label={surface() === 'chat' ? 'Show Agent TUI' : 'Show Chat UI'}
              onClick={() => props.onToggleAgentSurface?.()}
            >
              {surface() === 'chat' ? (
                <SquareTerminal aria-hidden="true" />
              ) : (
                <MessageSquare aria-hidden="true" />
              )}
            </PaneAction>
          )}
        </Show>
        <Show when={!props.zoomed}>
          <PaneAction
            title="Split Right"
            label="Split right"
            shortcut="dev.split-right"
            disabled={!props.canSplit}
            onClick={() => props.onSplit('row')}
          >
            <Columns2 aria-hidden="true" />
          </PaneAction>
          <PaneAction
            title="Split Down"
            label="Split down"
            shortcut="dev.split-down"
            disabled={!props.canSplit}
            onClick={() => props.onSplit('column')}
          >
            <Rows2 aria-hidden="true" />
          </PaneAction>
          <PaneAction
            title="Float Pane"
            label={`Float ${props.paneName} pane`}
            shortcut="dev.float-pane"
            pressed={props.floating}
            disabled={!props.floating && !props.canFloat}
            onClick={() => props.onFloat()}
          >
            <PictureInPicture2 aria-hidden="true" />
          </PaneAction>
        </Show>
        <PaneAction
          title={props.zoomed ? 'Restore Pane' : 'Zoom Pane'}
          label={props.zoomed ? `Restore ${props.paneName} pane` : `Zoom ${props.paneName} pane`}
          shortcut="dev.zoom-pane"
          pressed={props.zoomed}
          disabled={!props.zoomed && !props.canZoom}
          onClick={() => props.onZoom()}
        >
          {props.zoomed ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
        </PaneAction>
        <PaneAction
          title={props.canClose === false ? LAST_TERMINAL_CLOSE_HINT : 'Close Pane'}
          label={`Close ${props.paneName} pane`}
          shortcut="dev.close-pane"
          disabled={props.canClose === false}
          onClick={() => props.onClose()}
        >
          <X aria-hidden="true" />
        </PaneAction>
      </span>
      {/* A zoomed pane has the whole center and only two actions: it needs no menu. */}
      <Show when={!props.zoomed}>
        <span class="dev-pane-actions__menu">
          <PaneActionsMenu {...props} />
        </span>
      </Show>
    </span>
  )
}

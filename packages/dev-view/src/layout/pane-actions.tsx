/*
 * The actions at the top right of every center pane, in this order: Split Right, Split Down,
 * Float Pane, Zoom Pane, Close Pane. Each tooltip names the action and draws its chord as keys.
 * A zoomed pane shows only Restore Pane, pressed in the accent tint the side rail gives its
 * active destination, and Close Pane. An agent pane carries no CLI / Chat switch: Appearance ›
 * Agent view decides how every session shows its agent.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { Columns2, Maximize2, Minimize2, PictureInPicture2, Rows2, X } from '@lucide/solid'
import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { LAST_TERMINAL_CLOSE_HINT, ariaKeyshortcuts, chordCaps } from '../shortcuts'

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
}>

function PaneAction(props: {
  title: string
  label: string
  shortcut: string
  pressed?: boolean
  disabled?: boolean
  onClick(): void
  children: JSX.Element
}) {
  const caps = () => chordCaps(props.shortcut, platformModifierKey())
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
      aria-keyshortcuts={ariaKeyshortcuts(props.shortcut)}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? 'true' : 'false'}
      disabled={props.disabled}
      data-pane-action={props.shortcut}
      onClick={() => props.onClick()}
    >
      {props.children}
    </ActionButton>
  )
}

export function PaneActions(props: PaneActionsProps) {
  return (
    <span class="dev-pane-actions" role="group" aria-label={`${props.paneName} pane actions`}>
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
  )
}

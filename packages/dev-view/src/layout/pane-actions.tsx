/*
 * The actions at the top right of every center pane, in this order: Split Right, Split Down,
 * Float Pane, Zoom Pane, Close Pane. Each tooltip names the action and draws its chord as keys.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { Columns2, Maximize2, Minimize2, PictureInPicture2, Rows2, X } from '@lucide/solid'
import type { JSX } from '@solidjs/web'

import { chordCaps } from '../shortcuts'

export type PaneActionsProps = Readonly<{
  /** "terminal" or "editor": names the pane in each button's accessible name. */
  paneName: string
  floating: boolean
  zoomed: boolean
  /** Floating and zooming need another pane to come back to. */
  canFloat: boolean
  canZoom: boolean
  canSplit: boolean
  onSplit(direction: 'row' | 'column'): void
  onFloat(): void
  onZoom(): void
  onClose(): void
}>

function ariaKeys(caps: readonly string[]): string {
  const names: Readonly<Record<string, string>> = {
    '⌘': 'Meta',
    Ctrl: 'Control',
    '⇧': 'Shift',
    Shift: 'Shift',
    '⌥': 'Alt',
    Alt: 'Alt',
    '↩': 'Enter',
  }
  return caps.map((cap) => names[cap] ?? cap).join('+')
}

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
      variant="ghost"
      size="icon-xs"
      tooltip={props.title}
      tooltipShortcut={caps()}
      aria-label={props.label}
      aria-keyshortcuts={ariaKeys(caps())}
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
      <PaneAction
        title="Zoom Pane"
        label={`Zoom ${props.paneName} pane`}
        shortcut="dev.zoom-pane"
        pressed={props.zoomed}
        disabled={!props.zoomed && !props.canZoom}
        onClick={() => props.onZoom()}
      >
        {props.zoomed ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
      </PaneAction>
      <PaneAction
        title="Close Pane"
        label={`Close ${props.paneName} pane`}
        shortcut="dev.close-pane"
        onClick={() => props.onClose()}
      >
        <X aria-hidden="true" />
      </PaneAction>
    </span>
  )
}

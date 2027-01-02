/*
 * Closing a pane, or a session's tab, that runs something asks first, in a small card at what was
 * closed rather than a dialog over the whole view. Loaded with the Dev dialogs the first time a close asks.
 */
import { ArrowRight, TerminalSquare } from '@lucide/solid'
import { For } from 'solid-js'

import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EntityIcon } from '@adea-ai/ui/components/ui/entity-icon'
import { Popover, PopoverContent, PopoverTitle } from '@adea-ai/ui/components/ui/popover'

import { HarnessMark } from '../harness-mark'
import type { CliAgent } from '../terminal/agents'

/** A pane whose terminal runs something: the name of what it runs, and how to go to it. */
export type RunningPane = Readonly<{ running: string; agent?: CliAgent; show: () => void }>

export function CloseRunningPanes(props: {
  panes: readonly RunningPane[]
  /** The close ends the whole session, whatever the number of panes. */
  session?: boolean
  /** What the card points at: the pane's close button, or the session's tab. */
  anchor?: Element
  onCancel: () => void
  onClose: () => void
}) {
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel()
      }}
      {...(props.anchor ? { anchor: props.anchor } : {})}
      placement="bottom-end"
    >
      <PopoverContent data-dev-close-confirm="">
        <div class="flex flex-col gap-3">
          <PopoverTitle>
            {props.session
              ? 'Did you mean to close this session?'
              : props.panes.length === 1
                ? 'Did you mean to close this pane?'
                : 'Did you mean to close these panes?'}
          </PopoverTitle>
          <ul class="flex max-h-48 flex-col gap-1 overflow-y-auto">
            <For each={props.panes}>
              {(pane) => (
                <li class="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                  <EntityIcon
                    name={pane.agent?.name ?? 'Terminal'}
                    size="xs"
                    tone="bare"
                    icon={
                      pane.agent ? (
                        <HarnessMark harnessId={pane.agent.id} name={pane.agent.name} />
                      ) : (
                        <TerminalSquare aria-hidden="true" />
                      )
                    }
                  />
                  <span
                    class="min-w-0 truncate"
                    title={pane.running}
                  >{`${pane.running} is still running`}</span>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Show pane"
                    aria-label={`Show ${pane.running}`}
                    onClick={() => pane.show()}
                  >
                    <ArrowRight aria-hidden="true" />
                  </ActionButton>
                </li>
              )}
            </For>
          </ul>
          <div class="grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => props.onCancel()}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => props.onClose()}>
              {props.session
                ? 'Close Session'
                : props.panes.length === 1
                  ? 'Close Pane'
                  : 'Close Panes'}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/* The agents of a Roam session: its own, and the subagents it started. Each has a conversation. */
import type { RoamAgentRow, RoamSessionAgent } from '@adea-ai/types/roam/sessions'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Check } from '@lucide/solid'
import { For, Show } from 'solid-js'

const RUN: Readonly<Record<RoamAgentRow['run'], string>> = {
  busy: 'Working',
  failed: 'Failed',
  stopped: 'Stopped',
  idle: 'Done',
}

/** Menu items for switching between the main conversation and subagents inside the options menu. */
export function RoamAgentsMenuItems(props: {
  agent: RoamSessionAgent
  current: string
  separatorBefore?: boolean
  onOpen: (conversation: string) => void
  onArchive: (conversation: string, archived: boolean) => void
}) {
  const shown = () => props.current !== props.agent.main
  const archived = () =>
    props.agent.archivedSubagents.some(({ conversation }) => conversation === props.current)
  const rows = (list: readonly RoamAgentRow[]) => (
    <For each={list} keyed={(row) => row.conversation}>
      {(row) => (
        <DropdownMenuItem onSelect={() => props.onOpen(row().conversation)}>
          <span class="min-w-0 flex-1 truncate" title={row().name}>
            {row().name}
          </span>
          <span class="text-xs text-muted-foreground">{RUN[row().run]}</span>
          <Show when={props.current === row().conversation}>
            <Check class="size-4" aria-label="Shown now" />
          </Show>
        </DropdownMenuItem>
      )}
    </For>
  )
  return (
    <Show when={props.agent.subagents.length + props.agent.archivedSubagents.length > 0}>
      <Show when={props.separatorBefore}>
        <DropdownMenuSeparator />
      </Show>
      <DropdownMenuItem onSelect={() => props.onOpen(props.agent.main)}>
        <span class="min-w-0 flex-1 truncate">Main conversation</span>
        <Show when={!shown()}>
          <Check class="size-4" aria-label="Shown now" />
        </Show>
      </DropdownMenuItem>
      <Show when={props.agent.subagents.length > 0}>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Subagents</DropdownMenuLabel>
          {rows(props.agent.subagents)}
        </DropdownMenuGroup>
      </Show>
      <Show when={props.agent.archivedSubagents.length > 0}>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Archived</DropdownMenuLabel>
          {rows(props.agent.archivedSubagents)}
        </DropdownMenuGroup>
      </Show>
      <Show when={shown() && props.agent.may.archive}>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => props.onArchive(props.current, !archived())}>
          {archived() ? 'Restore this subagent' : 'Archive this subagent'}
        </DropdownMenuItem>
      </Show>
    </Show>
  )
}

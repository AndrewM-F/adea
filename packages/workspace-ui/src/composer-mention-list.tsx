import { ComposerMenu } from '@adea-ai/ui/components/conversation'
import { Listbox, ListboxItem } from '@adea-ai/ui/components/ui/listbox'
import type { AgentSummary } from '@adea-ai/types'
import { AtSign } from '@lucide/solid'
import { createMemo, For } from 'solid-js'

import { agentLabels } from './agent-code'

/**
 * The Agents an open `@` offers. The composer's field keeps the focus and the keys, and names the
 * lit row. Loaded with the first `@`, so a chat opens without the list box.
 */
export default function ComposerMentionList(props: {
  id: string
  rowId: (index: number) => string
  agents: readonly AgentSummary[]
  lit: number | undefined
  onLight: (index: number) => void
  onPick: (agent: AgentSummary) => void
}) {
  // Two of one name carry their codes, as the group's roster shows them.
  const labels = createMemo(() => agentLabels(props.agents, ({ name }) => name))
  return (
    <ComposerMenu label="Mention an Agent">
      <Listbox
        id={props.id}
        aria-label="Mention an Agent"
        virtualFocus
        activation="manual"
        value={null}
        onValueChange={(id: string | null) => {
          const agent = props.agents.find((entry) => entry.id === id)
          if (agent) props.onPick(agent)
        }}
      >
        <For each={props.agents}>
          {(agent, index) => (
            <ListboxItem
              id={props.rowId(index())}
              value={agent.id}
              index={index()}
              data-highlighted={props.lit === index() ? '' : undefined}
              // The field keeps focus and its caret.
              onPointerDown={(event: PointerEvent) => event.preventDefault()}
              onMouseMove={() => props.onLight(index())}
            >
              <AtSign aria-hidden="true" />
              <span class="truncate">{labels()[index()]}</span>
            </ListboxItem>
          )}
        </For>
      </Listbox>
    </ComposerMenu>
  )
}

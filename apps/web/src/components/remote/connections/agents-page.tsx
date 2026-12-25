import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import {
  LINKED_AGENT_PROVIDER,
  loadLinkedAgents,
  unlinkAgent,
  type LinkedAgent,
} from '../../../lib/remote-connections'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import { useAction } from '../dev-session-status'
import { RefreshButton } from '../remote-machines-view'
import { RemotePage } from '../shell/remote-page'
import { SignedOut } from '../signed-out'

/**
 * The agents of other providers linked to this account. Linking one makes a key that stays on the
 * computer that carries its messages, so it starts there; ending a link works from anywhere.
 */
export function LinkedAgentsPage() {
  const [agents, { refetch }] = createAsyncResource(loadLinkedAgents)
  const [ending, setEnding] = createSignal<LinkedAgent>()
  return (
    <RemotePage
      title="Connected agents"
      back="/connections"
      actions={<RefreshButton busy={agents.loading} onRefresh={refetch} />}
    >
      <Switch>
        <Match when={agents.error instanceof RemoteSignedOutError}>
          <SignedOut detail="Sign in again to see your agents." />
        </Match>
        <Match when={agents.error && !agents.latest}>
          <EmptyState
            announceAs="alert"
            title="Could not load your agents"
            detail="Check your connection."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </Match>
        <Match when={!agents.latest}>
          <LoadingSkeleton label="Loading agents" count={2} />
        </Match>
        <Match when={agents.latest?.length === 0}>
          <EmptyState
            title="No connected agents"
            detail="Connect a Grok Bot or an OpenAI dot from Agents in ADEA on your computer. It then answers in your chats here too."
          />
        </Match>
        <Match when={agents.latest}>
          {(list) => (
            <ItemGroup listLabel="Connected agents">
              <For each={list()}>
                {(agent) => (
                  <ItemGroupEntry
                    variant="outline"
                    size="lg"
                    trailing={
                      <>
                        <Show when={agent.state === 'pending'}>
                          <StatusChip tone="warning" label="Not finished" />
                        </Show>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          touchTarget="comfortable"
                          aria-label={`Disconnect ${agent.label}`}
                          onClick={() => setEnding(agent)}
                        >
                          Disconnect
                        </Button>
                      </>
                    }
                  >
                    <ItemTitle>{agent.label}</ItemTitle>
                    <ItemDescription>{LINKED_AGENT_PROVIDER[agent.provider]}</ItemDescription>
                  </ItemGroupEntry>
                )}
              </For>
            </ItemGroup>
          )}
        </Match>
      </Switch>
      <Show when={ending()}>
        {(agent) => (
          <DisconnectDialog
            agent={agent()}
            onClose={() => setEnding(undefined)}
            onDone={() => {
              setEnding(undefined)
              refetch()
            }}
          />
        )}
      </Show>
    </RemotePage>
  )
}

function DisconnectDialog(props: { agent: LinkedAgent; onClose: () => void; onDone: () => void }) {
  const action = useAction('Could not disconnect it. Try again.', 'remote-agent-disconnect')
  return (
    <ModalDialog
      open
      size="fit"
      title="Disconnect agent"
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={action.busy()}
            onClick={() =>
              void action.run(async () => {
                await unlinkAgent(props.agent.id)
                props.onDone()
              })
            }
          >
            Disconnect
          </Button>
        </div>
      }
    >
      <p class="text-sm">
        {props.agent.label} stops answering in every chat. To use it again, connect it from ADEA on
        your computer.
      </p>
    </ModalDialog>
  )
}

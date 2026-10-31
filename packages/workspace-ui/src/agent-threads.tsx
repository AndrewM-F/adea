import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { PanelRightClose } from 'lucide-solid'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'

import { LeadChildJobs } from './lead-child-jobs'
import { leadTurnCanCancel } from './lead-turn-state'

export type AgentThreadsPort = Pick<
  AgentHqApiClient,
  'getChannelLeadTurn' | 'getLeadTurnChildren' | 'cancelLeadTurnChild'
>

type ThreadsRead =
  | Readonly<{ state: 'loading' }>
  | Readonly<{ state: 'ready'; turn: ApiLeadTurnStatus | null }>
  | Readonly<{ state: 'unavailable' }>

const turnStateLabel = (turn: ApiLeadTurnStatus) => turn.state.replaceAll('_', ' ')

/**
 * Agent view's right sidebar: every session the durable agent runs for the
 * open conversation, the way a project lists its threads. The conversation's
 * current lead turn is the main thread; each child job it started is a thread
 * under it with its own state and cancel. A thread's session opens in Dev,
 * where it shows as a terminal or a chat.
 */
export function AgentThreads(props: {
  client: AgentThreadsPort
  workspaceId: string | undefined
  channelId: string | null
  onOpenSession?: (runtimeSessionId: string) => void
  onClose: () => void
}) {
  const [read, setRead] = createSignal<ThreadsRead>({ state: 'loading' })
  let epoch = 0
  const refresh = async () => {
    const current = ++epoch
    const workspaceId = props.workspaceId
    const channelId = props.channelId
    if (!workspaceId || !channelId) return
    try {
      const response = await props.client.getChannelLeadTurn(workspaceId, channelId)
      if (current === epoch) setRead({ state: 'ready', turn: response.leadTurn })
    } catch {
      if (current === epoch) setRead({ state: 'unavailable' })
    }
  }
  createEffect(() => {
    void props.workspaceId
    void props.channelId
    setRead({ state: 'loading' })
    void refresh()
  })
  const turn = () => {
    const value = read()
    return value.state === 'ready' ? value.turn : null
  }
  const live = () => leadTurnCanCancel({ turn: turn(), busy: false })
  createEffect(() => {
    if (!live()) return
    const timer = setInterval(() => void refresh(), 5_000)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(() => {
    epoch += 1
  })
  return (
    <aside class="workspace-threads" aria-label="Threads">
      <header class="workspace-threads__header">
        <h2 class="text-sm font-medium">Threads</h2>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Collapse threads"
          aria-label="Collapse threads"
          onClick={() => props.onClose()}
        >
          <PanelRightClose aria-hidden="true" />
        </ActionButton>
      </header>
      <div class="workspace-threads__body">
        <Show
          when={props.workspaceId && props.channelId}
          fallback={<EmptyDescription>Open a conversation to see its threads.</EmptyDescription>}
        >
          <Show when={read().state === 'unavailable'}>
            <EmptyDescription role="status">
              Threads could not be read right now.{' '}
              <Button size="sm" variant="ghost" onClick={() => void refresh()}>
                Retry
              </Button>
            </EmptyDescription>
          </Show>
          <Show when={read().state === 'loading'}>
            <EmptyDescription role="status">Loading threads…</EmptyDescription>
          </Show>
          <Show when={read().state === 'ready' && !turn()}>
            <EmptyDescription>
              No threads yet. They appear here when the agent starts work in this conversation.
            </EmptyDescription>
          </Show>
          <Show when={turn()}>
            {(current) => (
              <>
                <section aria-label="Lead thread" class="workspace-threads__lead">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-medium">Lead</span>
                    <Badge variant="outline">{turnStateLabel(current())}</Badge>
                  </div>
                  <Show when={props.onOpenSession && current().runtimeSessionId}>
                    {(sessionId) => (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => props.onOpenSession?.(sessionId())}
                      >
                        Open in Dev
                      </Button>
                    )}
                  </Show>
                </section>
                <Show when={current().dispatchId}>
                  <LeadChildJobs
                    client={props.client}
                    workspaceId={props.workspaceId!}
                    intentId={current().intentId}
                    live={live()}
                  />
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </aside>
  )
}

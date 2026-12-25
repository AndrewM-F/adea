// What a chat with an agent that lives with a provider shows above the composer (#387): that the
// agent keeps one memory across every chat it is in, and what became of the last message. Sent is
// never shown as answered: the provider's acceptance only means a run started.
import type { AgentHqApiClient, ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createEffect, createSignal, onCleanup, Show, untrack } from 'solid-js'

import { EXTERNAL_PROVIDER_LABELS, externalDeliveryText } from './external-agent-labels'

const POLL_MS = 3_000
/** Reads that may fail, or find a new message not handed over yet, before the wait is given up. */
const PATIENCE = 10

export function ExternalAgentChatStatus(props: {
  client: AgentHqApiClient
  workspaceId: string
  channelId: string
  agent: AgentSummary & { external: NonNullable<AgentSummary['external']> }
  /** Changes on every send, so a new message is followed at once. */
  sentKey: unknown
  onTimelineChange: () => void
}) {
  const [latest, setLatest] = createSignal<ApiExternalAgentDeliveryStatus>()
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Counts what is followed: a read for an earlier chat or send, or after closing, says nothing. */
  let following = 0
  /** The answered messages the timeline was last read with; undefined until this chat's first read. */
  let answered: string | undefined
  /** The newest message handed over, as last read. */
  let newest: ApiExternalAgentDeliveryStatus | undefined
  onCleanup(() => {
    following += 1
    if (timer) clearTimeout(timer)
  })

  const follow = (
    {
      client,
      workspaceId,
      channelId,
    }: { client: AgentHqApiClient } & Record<'workspaceId' | 'channelId', string>,
    // The newest message handed over before the one just sent, whose state is not the new one's.
    sentAfter: string | null | undefined
  ) => {
    if (timer) clearTimeout(timer)
    const mine = (following += 1)
    let patience = PATIENCE
    let open = false
    const read = async () => {
      const answer = await client
        .channelExternalDeliveries(workspaceId, channelId)
        .catch(() => undefined)
      if (mine !== following) return
      // A read that failed changes nothing on show; the next one answers.
      if (answer) {
        newest = answer.deliveries[0]
        const seen = answer.deliveries
          .flatMap((delivery) => (delivery.state === 'answered' ? [delivery.messageId] : []))
          .join()
        // The first read of a chat counts an answer too: it may have landed while another chat was
        // open, after the timeline on show was read.
        if (seen !== (answered ?? '')) untrack(() => props.onTimelineChange())
        answered = seen
      }
      // A signed-in workspace hands a message over a moment after it is posted.
      const awaited = sentAfter !== undefined && (newest?.messageId ?? null) === sentAfter
      setLatest(awaited ? undefined : newest)
      if (answer)
        open = answer.deliveries.some(({ state }) => state === 'queued' || state === 'sent')
      if (open || ((!answer || awaited) && patience-- > 0))
        timer = setTimeout(() => void read(), POLL_MS)
    }
    void read()
  }
  createEffect(
    () => ({
      client: props.client,
      workspaceId: props.workspaceId,
      channelId: props.channelId,
      sentKey: props.sentKey,
    }),
    (next, previous) => {
      const sameChat =
        previous?.channelId === next.channelId && previous.workspaceId === next.workspaceId
      if (!sameChat) {
        answered = undefined
        newest = undefined
        setLatest(undefined)
      }
      // The agent was read again, and nothing this follows changed.
      if (sameChat && previous.sentKey === next.sentKey && previous.client === next.client) return
      const sent = sameChat && previous.sentKey !== next.sentKey
      follow(next, sent ? (newest?.messageId ?? null) : undefined)
    }
  )

  const provider = () => EXTERNAL_PROVIDER_LABELS[props.agent.external.provider]
  return (
    <div class="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground" role="status">
      <span class="truncate">
        {provider()}
        <Show when={props.agent.external.sharedContext}> · Shares one memory across chats</Show>
        <Show when={props.agent.external.state === 'pending'}> · Waiting for its first answer</Show>
        <Show when={props.agent.external.state === 'revoked'}> · Unlinked</Show>
      </span>
      <Show when={externalDeliveryText(latest())}>
        {(text) => <span class="truncate">{text()}</span>}
      </Show>
    </div>
  )
}

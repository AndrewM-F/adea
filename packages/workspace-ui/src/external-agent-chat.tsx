// What a chat with an agent that lives with a provider shows above the composer (#387): that the
// agent keeps one memory across every chat it is in, and what became of the last message. Sent is
// never shown as answered: the provider's acceptance only means a run started.
import type { AgentHqApiClient, ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'

import { EXTERNAL_PROVIDER_LABELS, externalDeliveryText } from './external-agent-labels'

const POLL_MS = 3_000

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
  let stopped = false
  let answered = -1
  onCleanup(() => {
    stopped = true
    if (timer) clearTimeout(timer)
  })

  const read = async () => {
    if (timer) clearTimeout(timer)
    const channelId = props.channelId
    const answer = await props.client
      .channelExternalDeliveries(props.workspaceId, channelId)
      .catch(() => undefined)
    if (stopped || channelId !== props.channelId) return
    const deliveries = answer?.deliveries ?? []
    setLatest(deliveries[0])
    const count = deliveries.filter((delivery) => delivery.state === 'answered').length
    if (answered >= 0 && count !== answered) props.onTimelineChange()
    answered = count
    if (deliveries.some((delivery) => delivery.state === 'queued' || delivery.state === 'sent'))
      timer = setTimeout(() => void read(), POLL_MS)
  }
  createEffect(
    () => [props.channelId, props.sentKey] as const,
    () => {
      answered = -1
      void read()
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

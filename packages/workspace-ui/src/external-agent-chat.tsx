// What a chat with an agent that lives with a provider shows above the composer (#387): that the
// agent keeps one memory across every chat it is in, and what became of the last message. Sent is
// never shown as answered: the provider's acceptance only means a run started.
import type { AgentHqApiClient, ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createEffect, createSignal, onCleanup, Show, untrack } from 'solid-js'

import { cn } from '@adea-ai/app-ui/lib/utils'
import { Button } from '@adea-ai/ui/components/ui/button'

import { EXTERNAL_PROVIDER_LABELS, externalDeliveryText } from './external-agent-labels'
import type { ExternalAgentWaiting } from './external-agent-waiting'

/**
 * How soon this computer's own record is read again: often while most answers come, rarely once the
 * wait is long. A read that failed may have gone to Adea's server (a browser has no such record), so
 * it is never repeated at the fast pace.
 */
const pollMs = (waitedMs: number, answered: boolean) =>
  waitedMs >= 10 * 60_000 ? 15_000 : answered && waitedMs < 2 * 60_000 ? 1_000 : 3_000
/** How long reads may fail, or find a new message not handed over yet, before the wait is given up. */
const PATIENCE_MS = 30_000

export function ExternalAgentChatStatus(props: {
  client: AgentHqApiClient
  workspaceId: string
  channelId: string
  agent: AgentSummary & { external: NonNullable<AgentSummary['external']> }
  /** Changes on every send, so a new message is followed at once. */
  sentKey: unknown
  /** The newest message just posted in this chat, when known. */
  sentMessageId?: string
  /** Reads the timeline again; settles once it is on show. */
  onTimelineChange: () => unknown
  /** The answer awaited now, for the row at the end of the conversation. */
  onWaitingChange?: (waiting: ExternalAgentWaiting | undefined) => void
}) {
  const [latest, setLatest] = createSignal<ApiExternalAgentDeliveryStatus>()
  const [waiting, setWaiting] = createSignal(false)
  const [retrying, setRetrying] = createSignal(false)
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
    sentAfter: string | null | undefined,
    // The exact message id just posted, when known, so an earlier answered delivery never masks it.
    sentMessageId: string | undefined
  ) => {
    if (timer) clearTimeout(timer)
    const mine = (following += 1)
    const from = Date.now()
    let open = false
    const show = (
      phase: ExternalAgentWaiting['phase'] | undefined,
      messageId?: string,
      workingText?: string
    ) => {
      setWaiting(phase !== undefined)
      untrack(() =>
        props.onWaitingChange?.(
          phase && { channelId, messageId, phase, ...(workingText ? { workingText } : {}) }
        )
      )
    }
    if (sentAfter !== undefined || sentMessageId !== undefined) show('sending', sentMessageId)
    const read = async () => {
      const answer = await client
        .channelExternalDeliveries(workspaceId, channelId)
        .catch(() => undefined)
      if (mine !== following) return
      let landed: unknown
      // A read that failed changes nothing on show; the next one answers.
      if (answer) {
        newest = answer.deliveries[0]
        const seen = answer.deliveries
          .flatMap((delivery) => (delivery.state === 'answered' ? [delivery.messageId] : []))
          .join()
        // The first read of a chat counts an answer too: it may have landed while another chat was
        // open, after the timeline on show was read.
        if (seen !== (answered ?? '')) landed = untrack(() => props.onTimelineChange())
        answered = seen
      }
      const matchedSent =
        sentMessageId !== undefined
          ? answer?.deliveries.find((delivery) => delivery.messageId === sentMessageId)
          : undefined
      // A signed-in workspace hands a message over a moment after it is posted.
      const awaited =
        sentMessageId !== undefined
          ? matchedSent === undefined
          : sentAfter !== undefined && (newest?.messageId ?? null) === sentAfter
      const tracked = matchedSent ?? newest
      setLatest(awaited ? undefined : tracked)
      if (answer)
        open = answer.deliveries.some(({ state }) => state === 'queued' || state === 'sent')
      const activeWorking =
        answer?.workingStatus && Date.parse(answer.workingStatus.expiresAt) > Date.now()
          ? answer.workingStatus.text
          : undefined
      const trying = (!answer || awaited) && Date.now() - from < PATIENCE_MS
      if (awaited && trying) show('sending', sentMessageId, activeWorking)
      else if (tracked?.messageId && (tracked.state === 'queued' || tracked.state === 'sent'))
        show(tracked.state, tracked.messageId, activeWorking)
      else if (activeWorking) show('sent', tracked?.messageId ?? undefined, activeWorking)
      // The wait ends on screen when the answer is there to take its place.
      else
        void Promise.resolve(landed)
          .catch(() => undefined)
          .then(() => {
            if (mine === following) show(undefined)
          })
      if (open || trying || Boolean(activeWorking))
        timer = setTimeout(() => void read(), pollMs(Date.now() - from, answer !== undefined))
    }
    void read()
  }
  createEffect(
    () => ({
      client: props.client,
      workspaceId: props.workspaceId,
      channelId: props.channelId,
      sentKey: props.sentKey,
      sentMessageId: props.sentMessageId,
    }),
    (next, previous) => {
      const sameChat =
        previous?.channelId === next.channelId && previous.workspaceId === next.workspaceId
      if (!sameChat) {
        answered = undefined
        newest = undefined
        setLatest(undefined)
        setWaiting(false)
        untrack(() => props.onWaitingChange?.(undefined))
      }
      // The agent was read again, and nothing this follows changed.
      if (
        sameChat &&
        previous.sentKey === next.sentKey &&
        previous.sentMessageId === next.sentMessageId &&
        previous.client === next.client
      )
        return
      const sent =
        (sameChat &&
          (previous.sentKey !== next.sentKey || previous.sentMessageId !== next.sentMessageId)) ||
        (!sameChat && next.sentMessageId !== undefined)
      follow(
        next,
        sent ? (newest?.messageId ?? null) : undefined,
        sent ? next.sentMessageId : undefined
      )
    }
  )

  const canRetry = () =>
    latest()?.state === 'failed' &&
    Boolean(latest()?.messageId) &&
    props.agent.external.state !== 'revoked'

  const retryFailed = async () => {
    const messageId = latest()?.messageId
    if (!messageId || retrying()) return
    setRetrying(true)
    try {
      const result = await props.client.retryExternalDelivery(
        props.workspaceId,
        props.channelId,
        messageId
      )
      setLatest(result.delivery)
      follow(
        { client: props.client, workspaceId: props.workspaceId, channelId: props.channelId },
        undefined,
        messageId
      )
    } catch {
      // Keep the failed state on screen so the person can try again.
    } finally {
      setRetrying(false)
    }
  }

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
        {/* The row at the end of the conversation shows a wait; its changing lines are not read out. */}
        {(text) => (
          <div class="flex min-w-0 items-center gap-2">
            <span
              class={cn({
                truncate: !waiting(),
                'sr-only': waiting(),
                'text-destructive': latest()?.state === 'failed',
              })}
            >
              {text()}
            </span>
            <Show when={canRetry()}>
              <Button
                type="button"
                variant="outline"
                size="2xs"
                class="shrink-0"
                disabled={retrying()}
                onClick={() => void retryFailed()}
              >
                {retrying() ? 'Retrying…' : 'Retry'}
              </Button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}

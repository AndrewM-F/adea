// Carries the agents that live with a provider (#387) which this desktop linked in a signed-in
// workspace. Their chats are Adea's and sealed under the workspace's content key, which only this
// window holds here: so the window reads each new message the person posted to such an agent and
// hands its text to this machine to deliver, and takes back each answer this machine opened to
// post as the agent. Any of the person's devices may post the message; this desktop delivers it
// while the workspace is open on it.
import type {
  AgentHqApiClient,
  ApiExternalAgentHistoryEntry,
  ApiExternalAgentLink,
} from '@adea-ai/api-client'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

const POLL_MS = 3_000
/** With nothing linked from this machine the workspace is looked at again rarely. */
const IDLE_POLL_MS = 30_000
const CHANNELS_REFRESH_MS = 30_000
const PAGE = 20
/** A message older than this was never this machine's to deliver (it predates the link). */
const DELIVER_WITHIN_MS = 24 * 60 * 60 * 1000

type CarrierClient = Pick<
  AgentHqApiClient,
  | 'signedInExternalAgentLinks'
  | 'listChannels'
  | 'listMessages'
  | 'channelExternalDeliveries'
  | 'deliverExternalAgentMessage'
  | 'heldExternalAgentReplies'
  | 'postExternalAgentReply'
>

/** The messages of one chat page this machine should still hand to its agent, oldest first. */
export function messagesToDeliver(
  page: readonly OpenedMessage[],
  handedOut: ReadonlyMap<string, string>,
  now: number
): readonly OpenedMessage[] {
  return page.filter(
    (message) =>
      message.sender.kind === 'user' &&
      !message.deleted &&
      !message.threadRootMessageId &&
      typeof message.bodyText === 'string' &&
      message.bodyText.trim() !== '' &&
      now - Date.parse(message.createdAt) <= DELIVER_WITHIN_MS &&
      // Not yet handed out, or handed out and still waiting for its text (this machine restarted).
      (!handedOut.has(message.id) || handedOut.get(message.id) === 'queued')
  )
}

/** What came before `message` in its page, as the agent is shown it. */
export function historyBefore(
  page: readonly OpenedMessage[],
  message: OpenedMessage
): ApiExternalAgentHistoryEntry[] {
  return page
    .filter(
      (entry) =>
        entry.sequence < message.sequence &&
        !entry.deleted &&
        !entry.threadRootMessageId &&
        typeof entry.bodyText === 'string' &&
        entry.bodyText.trim() !== ''
    )
    .map((entry) => ({
      role: entry.sender.kind === 'agent' ? ('agent' as const) : ('person' as const),
      text: entry.bodyText!,
    }))
}

/**
 * Runs until the returned stop is called. `onPosted` is told each chat an answer was posted in, so
 * an open timeline reloads at once.
 */
export function startExternalAgentCarrier(
  options: Readonly<{
    client: CarrierClient
    workspaceId: string
    onPosted?: (channelId: string) => void
    now?: () => number
  }>
): () => void {
  const { client, workspaceId } = options
  const now = options.now ?? Date.now
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let channels: readonly ChannelSummary[] = []
  let channelsReadAt = 0

  const directChannel = async (agentId: string) => {
    const find = () =>
      channels.find(
        (channel) =>
          channel.kind === 'direct_agent' &&
          channel.agentId === agentId &&
          channel.lifecycleState === 'active'
      )
    if (!find() || now() - channelsReadAt > CHANNELS_REFRESH_MS) {
      channels = await client.listChannels(workspaceId)
      channelsReadAt = now()
    }
    return find()
  }

  const deliverNew = async (link: ApiExternalAgentLink) => {
    const channel = await directChannel(link.agentId)
    if (!channel) return
    const [page, delivered] = await Promise.all([
      client.listMessages(workspaceId, channel.id, { tail: true, limit: PAGE }),
      client.channelExternalDeliveries(workspaceId, channel.id),
    ])
    const handedOut = new Map(
      delivered.deliveries.flatMap((delivery) =>
        delivery.messageId ? [[delivery.messageId, delivery.state] as const] : []
      )
    )
    for (const message of messagesToDeliver(page.messages, handedOut, now())) {
      if (stopped) return
      await client.deliverExternalAgentMessage(workspaceId, {
        agentId: link.agentId,
        channelId: channel.id,
        messageId: message.id,
        text: message.bodyText!,
        history: historyBefore(page.messages, message),
      })
    }
  }

  const postHeld = async () => {
    for (const reply of await client.heldExternalAgentReplies(workspaceId)) {
      if (stopped) return
      await client.postExternalAgentReply(workspaceId, reply)
      options.onPosted?.(reply.channelId)
    }
  }

  const pass = async (): Promise<number> => {
    const links = (await client.signedInExternalAgentLinks(workspaceId)).filter(
      (link) => link.state !== 'revoked'
    )
    if (!links.length) return IDLE_POLL_MS
    for (const link of links)
      if (link.webhookSet)
        await deliverNew(link).catch(() => {
          // A chat that cannot be read now is read again on the next pass.
        })
    await postHeld().catch(() => {
      // Kept on this machine and by the relay: posted on the next pass.
    })
    return POLL_MS
  }

  const loop = () => {
    if (stopped) return
    void pass()
      .catch(() => POLL_MS)
      .then((delay) => {
        if (!stopped) timer = setTimeout(loop, delay)
      })
  }
  loop()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

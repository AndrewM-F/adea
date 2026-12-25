// Carries the agents that live with a provider (#387) which this desktop linked in a signed-in
// workspace. Their chats are Adea's and sealed under the workspace's content key, which only this
// window holds here: so the window reads each new message the person posted to such an agent and
// hands its text to this machine to deliver, and takes back each answer this machine opened to
// post as the agent. Any of the person's devices may post the message; this desktop delivers it
// while the workspace is open on it.
//
// In a group (#388) the message is handed over only when its turn asks the agent, and the answer is
// posted only while that turn is live: the server refuses it otherwise, and it is dropped here.
import {
  ApiClientError,
  type AgentHqApiClient,
  type ApiAddressedTurn,
  type ApiExternalAgentHistoryEntry,
  type ApiExternalAgentLink,
} from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, OpenedMessage } from '@adea-ai/types'

const POLL_MS = 3_000
/** With nothing linked from this machine the workspace is looked at again rarely. */
const IDLE_POLL_MS = 30_000
const CHANNELS_REFRESH_MS = 30_000
const PAGE = 20
/** A message older than this was never this machine's to deliver (it predates the link). */
const DELIVER_WITHIN_MS = 24 * 60 * 60 * 1000
/** A group's turns are read on every this many passes: an answer takes far longer than that. */
const GROUP_PASSES = 2

type CarrierClient = Pick<
  AgentHqApiClient,
  | 'signedInExternalAgentLinks'
  | 'listChannels'
  | 'listMessages'
  | 'channelExternalDeliveries'
  | 'deliverExternalAgentMessage'
  | 'heldExternalAgentReplies'
  | 'postExternalAgentReply'
  | 'dropExternalAgentReply'
  | 'listAddressedTurns'
  | 'cancelAddressedTurn'
  | 'getMessage'
  | 'deliverExternalAgentGroupMessage'
>

type Names = ReadonlyMap<string, Pick<AgentSummary, 'name'>>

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

/** Who said a group message, as the provider is told: agents by name, coworkers not by theirs. */
function groupAuthor(entry: OpenedMessage, ownerUserId: string, agents: Names): string {
  if (entry.sender.kind === 'agent') return agents.get(entry.sender.agentId)?.name ?? 'Agent'
  if (entry.sender.kind === 'user' && entry.sender.userId === ownerUserId) return 'Person'
  return entry.sender.kind === 'user' ? 'Coworker' : 'Adea'
}

/** What came before `message` in its page, as the agent is shown it; `author` names who, in a group. */
export function historyBefore(
  page: readonly OpenedMessage[],
  message: OpenedMessage,
  author?: (entry: OpenedMessage) => string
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
      ...(author ? { author: author(entry) } : {}),
    }))
}

const isLive = (turn: ApiAddressedTurn) => turn.state === 'claimed' || turn.state === 'dispatching'

/** Whether an answer can never be posted: its group turn ended, or the person is out of the group. */
function refusedForGood(error: unknown): boolean {
  return error instanceof ApiClientError && [403, 404, 409].includes(error.status)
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
    /** The workspace's conversations as the window holds them, so a new group is carried at once. */
    channels?: () => readonly ChannelSummary[]
    /** The workspace's agents, to name them to a provider in a group. */
    agents?: () => readonly AgentSummary[]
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

  const names = (): Names => new Map((options.agents?.() ?? []).map((agent) => [agent.id, agent]))

  /** Hands one group turn's message over; true once there is nothing left to do for it here. */
  const deliverTurn = async (
    channel: ChannelSummary,
    turn: ApiAddressedTurn,
    turns: readonly ApiAddressedTurn[]
  ): Promise<boolean> => {
    if (now() - Date.parse(turn.createdAt) > DELIVER_WITHIN_MS) return true
    const { message } = await client.getMessage(workspaceId, turn.triggerMessageId)
    const giveUp = async () => {
      await client.cancelAddressedTurn(workspaceId, channel.id, turn.id)
      return true
    }
    if (message.deleted) return giveUp()
    // Not opened yet (the content key is on its way): read again on a later pass.
    if (!message.bodyText?.trim()) return false
    const before = await client.listMessages(workspaceId, channel.id, {
      beforeSequence: message.sequence,
      limit: PAGE,
    })
    const agents = names()
    const named = (agentId: string) => agents.get(agentId)?.name ?? 'Agent'
    try {
      await client.deliverExternalAgentGroupMessage(workspaceId, {
        agentId: turn.agentId,
        channelId: channel.id,
        messageId: message.id,
        text: message.bodyText,
        history: historyBefore(before.messages, message, (entry) =>
          groupAuthor(entry, turn.addresserUserId, agents)
        ),
        group: {
          title: channel.title,
          participants: channel.participants.flatMap((participant) =>
            participant.kind === 'agent' ? [named(participant.agentId)] : []
          ),
          addressed: turns
            .filter((other) => other.triggerMessageId === turn.triggerMessageId)
            .map((other) => named(other.agentId)),
        },
      })
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 413) return giveUp()
      throw error
    }
    return true
  }

  // Where each group's turns were read to, and the turns after that already handed over. The mark
  // stops before the first turn still waiting, so that one is read again with its state as it is.
  const read = new Map<string, { after?: string; done: Set<string> }>()

  const deliverGroup = async (channel: ChannelSummary, linked: ReadonlySet<string>) => {
    const mark = read.get(channel.id) ?? { done: new Set<string>() }
    read.set(channel.id, mark)
    let after = mark.after
    let waiting = false
    for (;;) {
      const page = await client
        .listAddressedTurns(workspaceId, channel.id, after ? { after } : {})
        .catch((error: unknown) => {
          // The turn it was read to is no longer this person's to see: start over next time.
          if (error instanceof ApiClientError && error.status === 400) read.delete(channel.id)
          throw error
        })
      for (const turn of page.turns) {
        if (stopped) return
        const settled =
          !linked.has(turn.agentId) ||
          !isLive(turn) ||
          mark.done.has(turn.id) ||
          (await deliverTurn(channel, turn, page.turns).catch(() => false))
        if (!settled) waiting = true
        if (!waiting) {
          mark.after = turn.id
          mark.done.delete(turn.id)
        } else if (settled) mark.done.add(turn.id)
      }
      if (!page.nextAfter) return
      after = page.nextAfter
    }
  }

  const deliverGroups = async (links: readonly ApiExternalAgentLink[]) => {
    const linked = new Set(links.map((link) => link.agentId))
    const groups = (options.channels?.() ?? channels).filter(
      (channel) =>
        channel.kind === 'group' &&
        channel.workspaceId === workspaceId &&
        channel.lifecycleState === 'active' &&
        channel.participants.some(
          (participant) => participant.kind === 'agent' && linked.has(participant.agentId)
        )
    )
    for (const channel of groups) {
      if (stopped) return
      await deliverGroup(channel, linked).catch(() => {
        // A group that cannot be read now is read again on a later pass.
      })
    }
  }

  const postHeld = async () => {
    for (const reply of await client.heldExternalAgentReplies(workspaceId)) {
      if (stopped) return
      try {
        await client.postExternalAgentReply(workspaceId, reply)
        options.onPosted?.(reply.channelId)
      } catch (error) {
        // One answer that cannot be posted never holds back the others: it is kept for the next
        // pass, unless its group no longer takes it.
        if (reply.group && refusedForGood(error))
          await client.dropExternalAgentReply(workspaceId, reply.relayReplyId)
      }
    }
  }

  let passes = 0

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
    if (passes++ % GROUP_PASSES === 0) await deliverGroups(links.filter((link) => link.webhookSet))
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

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
import { groupReadableFrom } from './group-lead-context-source'

/** Slow fallback poll when push events are unavailable or a socket is down. */
export const EXTERNAL_AGENT_CARRIER_FALLBACK_POLL_MS = 60_000
const RETRY_BASE_MS = 3_000
/** With nothing linked from this machine the workspace is looked at again rarely. */
const IDLE_POLL_MS = 60_000
const CHANNELS_REFRESH_MS = 30_000
/**
 * A pass looks at this machine every time, but reads a chat from Adea only when a message arrived in
 * the workspace (`activity`), and this often whatever happened: the window hears of no message while
 * nobody uses it, and a chat read on every pass all day is more database statements than octy.ink
 * has for everyone.
 */
const READ_ANYWAY_MS = 60_000
/**
 * A chat with something still to hand over (its text is not opened yet, a call failed) is read again
 * this soon, then half as often each time.
 */
const READ_AGAIN_MS = 10_000
/** The longest an answer Adea keeps refusing waits before it is posted again. */
const POST_AGAIN_MAX_MS = 600_000
const PAGE = 20
const WAITING_LINK_MS = 5_000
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
  | 'getGroupStanding'
  | 'deliverExternalAgentGroupMessage'
> &
  Partial<Pick<AgentHqApiClient, 'onExternalAgentRepliesWaiting' | 'listArtifactsByIds'>>

type Names = ReadonlyMap<string, Pick<AgentSummary, 'name'>>

/**
 * The messages of one chat page this machine should still hand to its agent, oldest first: only the
 * link owner's. The agent answers on their account and with its one memory, so another person who
 * can write in the chat cannot ask it, as in a group.
 */

/**
 * What an agent is told of a message's files. With `namesOnly` it carries no reference to read the
 * file by, so no copy of it is shared: a group's files may be anybody's in it, and the switch that
 * shares files is one person's, for their own chat with the agent.
 */
async function attachmentMeta(
  client: CarrierClient,
  workspaceId: string,
  message: OpenedMessage,
  namesOnly = false
): Promise<
  readonly { name: string; mimeType?: string; sizeBytes?: number; reference?: string }[] | undefined
> {
  if (!message.artifactIds.length || !client.listArtifactsByIds) return undefined
  try {
    const artifacts = await client.listArtifactsByIds(workspaceId, message.artifactIds.slice(0, 10))
    const meta = artifacts
      .filter((artifact) => !artifact.unopened && artifact.filename)
      .map((artifact) => {
        const published = artifact.provenance?.['url']
        const details = artifact.provenance?.['details']
        const detailUrl =
          details && typeof details === 'object' && !Array.isArray(details)
            ? (details as { url?: unknown }).url
            : undefined
        const link =
          typeof published === 'string' && published.startsWith('https://')
            ? published
            : typeof detailUrl === 'string' && detailUrl.startsWith('https://')
              ? detailUrl
              : undefined
        const reference = namesOnly ? undefined : (link ?? artifact.location.reference)
        return {
          name: artifact.filename.slice(0, 160),
          ...(artifact.mediaType ? { mimeType: artifact.mediaType } : {}),
          ...(Number.isFinite(artifact.sizeBytes) ? { sizeBytes: artifact.sizeBytes } : {}),
          ...(reference ? { reference } : {}),
        }
      })
    return meta.length ? meta : undefined
  } catch {
    return undefined
  }
}

export function messagesToDeliver(
  page: readonly OpenedMessage[],
  handedOut: ReadonlyMap<string, string>,
  now: number,
  ownerUserId: string
): readonly OpenedMessage[] {
  return page.filter(
    (message) =>
      message.sender.kind === 'user' &&
      message.sender.userId === ownerUserId &&
      !message.deleted &&
      !message.threadRootMessageId &&
      // A user message mirrored from the external agent's own chat must never loop back to its webhook.
      !message.externalSessionRef?.startsWith('external-agent:') &&
      typeof message.bodyText === 'string' &&
      (message.bodyText.trim() !== '' || message.artifactIds.length > 0) &&
      now - Date.parse(message.createdAt) <= DELIVER_WITHIN_MS &&
      // Not yet handed out, or handed out and still waiting for its text (this machine restarted).
      (!handedOut.has(message.id) || handedOut.get(message.id) === 'queued')
  )
}

/** Who said a group message, as the provider is told: agents by name, coworkers not by theirs. */
function groupAuthor(entry: OpenedMessage, ownerUserId: string, agents: Names): string {
  if (entry.sender.kind === 'agent') return agents.get(entry.sender.agentId)?.name ?? 'Agent'
  if (entry.sender.kind === 'user' && entry.sender.userId === ownerUserId) return 'Person'
  return entry.sender.kind === 'user' ? 'Coworker' : 'ADEA'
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
    /** The workspace's agents: whose account a linked one answers on, and their names in a group. */
    agents?: () => readonly AgentSummary[]
    /** A conversation's newest message as the window last heard, so one with news is read next. */
    latestSequence?: (channelId: string) => number | undefined
    /** Changes with every message in the workspace the window hears of; without it each pass reads. */
    activity?: () => unknown
    /** Subscribes to workspace message activity so outgoing messages wake delivery right away. */
    subscribeActivity?: (listener: () => void) => () => void
    now?: () => number
  }>
): () => void {
  const { client, workspaceId } = options
  const now = options.now ?? Date.now
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let channels: readonly ChannelSummary[] = []
  let channelsReadAt = 0

  // When each chat was last read, what was heard of it then, and how many reads in a row left something to do.
  const reads = new Map<string, { at: number; heard: unknown; left: number }>()
  const due = (channelId: string, heard: unknown, readAnyway: boolean) => {
    const last = reads.get(channelId)
    if (!last || !(options.activity || options.latestSequence)) return true
    const age = now() - last.at
    return (
      last.heard !== heard ||
      (readAnyway && age >= READ_ANYWAY_MS) ||
      (last.left > 0 && age >= READ_AGAIN_MS * 2 ** (last.left - 1))
    )
  }
  /** Reads a chat if it is due; `read` answers whether something in it is left for a later pass. */
  const readWhenDue = async (
    channelId: string,
    read: () => Promise<boolean>,
    heard: unknown = options.activity?.(),
    readAnyway = true
  ) => {
    if (!due(channelId, heard, readAnyway)) return
    // Taken before the read, so a message that arrives during it is read on the next pass.
    const left = (reads.get(channelId)?.left ?? 0) + 1
    const state = { at: now(), heard, left }
    reads.set(channelId, state)
    if (!(await read())) state.left = 0
  }

  const readAt = ({ id }: ChannelSummary) => reads.get(id)?.at ?? -Infinity

  /** Every chat of an agent: it can have several, each with a topic of its own. */
  const directChannels = async (agentId: string) => {
    const find = () => {
      const known = new Map(
        [...channels, ...(options.channels?.() ?? [])].map((channel) => [channel.id, channel])
      )
      return [...known.values()].filter(
        (channel) =>
          channel.kind === 'direct_agent' &&
          channel.agentId === agentId &&
          channel.lifecycleState === 'active' &&
          (channel.workspaceId ?? workspaceId) === workspaceId
      )
    }
    // The window's own list follows the workspace's events; Adea is asked only for a chat it lacks.
    if (!find().length && now() - channelsReadAt > CHANNELS_REFRESH_MS) {
      channels = await client.listChannels(workspaceId)
      channelsReadAt = now()
    }
    return find()
  }

  /**
   * Reads the agent's chats with something new, and once a minute one other in turn: a message the
   * window did not hear of is found that way without every quiet chat being read all the time.
   */
  const deliverNew = async (link: ApiExternalAgentLink) => {
    const ownerUserId = options.agents?.().find((agent) => agent.id === link.agentId)
      ?.external?.ownerUserId
    // The workspace's agents are not read yet: looked at again on a later pass.
    if (!ownerUserId) return
    const chats = await directChannels(link.agentId)
    // Of the chats nothing was heard of, one is read each time: the one read longest ago.
    const looked = Math.max(...chats.map(readAt))
    const longest = chats.toSorted((one, two) => readAt(one) - readAt(two))[0]
    for (const channel of chats) {
      if (stopped) return
      const heard = options.latestSequence
        ? options.latestSequence(channel.id)
        : options.activity?.()
      const readAnyway = channel === longest && now() - looked >= READ_ANYWAY_MS
      await readWhenDue(
        channel.id,
        () => deliverChat(link, channel, ownerUserId),
        heard,
        readAnyway
      ).catch(() => {
        // A chat that cannot be read now is read again on a later pass, and does not hold up the rest.
      })
    }
  }

  /** Hands over one chat's new messages; true while one of them cannot be read yet. */
  const deliverChat = async (
    link: ApiExternalAgentLink,
    channel: ChannelSummary,
    ownerUserId: string
  ) => {
    const [page, delivered] = await Promise.all([
      client.listMessages(workspaceId, channel.id, { tail: true, limit: PAGE }),
      client.channelExternalDeliveries(workspaceId, channel.id),
    ])
    const handedOut = new Map(
      delivered.deliveries.flatMap((delivery) =>
        delivery.messageId ? [[delivery.messageId, delivery.state] as const] : []
      )
    )
    for (const message of messagesToDeliver(page.messages, handedOut, now(), ownerUserId)) {
      if (stopped) return true
      await client.deliverExternalAgentMessage(workspaceId, {
        agentId: link.agentId,
        channelId: channel.id,
        messageId: message.id,
        text: message.bodyText!,
        history: historyBefore(page.messages, message),
        attachments: await attachmentMeta(client, workspaceId, message),
      })
    }
    // Not opened yet (the content key is on its way).
    return page.messages.some(
      (message) =>
        message.sender.kind === 'user' &&
        !message.deleted &&
        !message.threadRootMessageId &&
        message.bodyText === undefined &&
        !handedOut.has(message.id) &&
        now() - Date.parse(message.createdAt) <= DELIVER_WITHIN_MS
    )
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
    const [before, readableFrom] = await Promise.all([
      client.listMessages(workspaceId, channel.id, {
        beforeSequence: message.sequence,
        limit: PAGE,
      }),
      groupReadableFrom(client, workspaceId, channel.id, turn.agentId),
    ])
    // The answer is posted to everyone, so the agent is told only what everyone here reads,
    // from when it joined.
    const shared = before.messages.filter((entry) => entry.sequence >= readableFrom)
    const agents = names()
    const named = (agentId: string) => agents.get(agentId)?.name ?? 'Agent'
    try {
      await client.deliverExternalAgentGroupMessage(workspaceId, {
        agentId: turn.agentId,
        channelId: channel.id,
        messageId: message.id,
        text: message.bodyText,
        history: historyBefore(shared, message, (entry) =>
          groupAuthor(entry, turn.addresserUserId, agents)
        ),
        attachments: await attachmentMeta(client, workspaceId, message, true),
        group: {
          title: channel.unopened ? 'Group' : channel.title,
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

  /** Hands a group's new turns over; answers whether one still waits. */
  const deliverGroup = async (
    channel: ChannelSummary,
    linked: ReadonlySet<string>
  ): Promise<boolean> => {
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
        if (stopped) return true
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
      if (!page.nextAfter) return waiting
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
      await readWhenDue(channel.id, () => deliverGroup(channel, linked)).catch(() => {
        // A group that cannot be read now is read again on a later pass.
      })
    }
  }

  // Answers Adea would not take: how often, and when each is tried again.
  const refused = new Map<string, { times: number; until: number }>()

  const resolvePostChannel = async (agentId: string): Promise<string | undefined> => {
    const chats = await directChannels(agentId)
    return chats[0]?.id
  }

  const postHeld = async () => {
    for (const reply of await client.heldExternalAgentReplies(workspaceId)) {
      if (stopped) return
      const before = refused.get(reply.relayReplyId)
      if (before && before.until > now()) continue
      const channelId = reply.channelId ?? (await resolvePostChannel(reply.agentId))
      if (!channelId) continue
      try {
        await client.postExternalAgentReply(workspaceId, reply, channelId)
        refused.delete(reply.relayReplyId)
        options.onPosted?.(channelId)
      } catch (error) {
        // One answer that cannot be posted never holds back the others: it is kept for a later
        // pass, unless its group no longer takes it.
        const times = (before?.times ?? 0) + 1
        refused.set(reply.relayReplyId, {
          times,
          until: now() + Math.min(RETRY_BASE_MS * 2 ** (times - 1), POST_AGAIN_MAX_MS),
        })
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
    return EXTERNAL_AGENT_CARRIER_FALLBACK_POLL_MS
  }

  let inFlight = false
  let wakeAgain = false

  const schedule = (delay: number) => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(loop, delay)
  }

  const loop = () => {
    if (stopped) return
    if (inFlight) {
      wakeAgain = true
      return
    }
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    inFlight = true
    void pass()
      .catch(() => EXTERNAL_AGENT_CARRIER_FALLBACK_POLL_MS)
      .then((delay) => {
        inFlight = false
        if (stopped) return
        if (wakeAgain) {
          wakeAgain = false
          loop()
          return
        }
        schedule(delay)
      })
  }

  const stopReplies = client.onExternalAgentRepliesWaiting?.(workspaceId, () => loop())
  const stopActivity = options.subscribeActivity?.(() => loop())
  loop()
  return () => {
    stopped = true
    stopReplies?.()
    stopActivity?.()
    if (timer) clearTimeout(timer)
  }
}

/**
 * Looks at links whose agent has yet to answer its first check, until each did. The answer comes
 * back to this machine alone, often after the Connect sheet was closed, and nothing else tells the
 * window: the agent would read "Waiting for its first answer" until the app was restarted.
 */
export function watchWaitingLinks(
  options: Readonly<{
    client: Pick<AgentHqApiClient, 'externalAgentLink'>
    workspaceId: string
    agentIds: readonly string[]
    /** An agent answered, or was unlinked: the roster should be read again. */
    onAnswered: () => void
  }>
): () => void {
  let waiting = options.agentIds
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const look = async () => {
    const still: string[] = []
    for (const agentId of waiting) {
      const state = await options.client.externalAgentLink(options.workspaceId, agentId).then(
        ({ link }) => link.state,
        // A link another machine made is not this one's to look at.
        (error: unknown) =>
          error instanceof ApiClientError && error.status === 404 ? undefined : 'pending'
      )
      if (stopped) return
      if (state === 'pending') still.push(agentId)
      else if (state) options.onAnswered()
    }
    waiting = still
    schedule()
  }
  const schedule = () => {
    if (waiting.length) timer = setTimeout(() => void look(), WAITING_LINK_MS)
  }
  schedule()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

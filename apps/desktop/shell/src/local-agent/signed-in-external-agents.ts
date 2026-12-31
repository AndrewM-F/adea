// Agents that live with a provider (#387), linked from this machine in a signed-in workspace. The
// agent and its chat are Adea's there, sealed under the workspace's content key, which this shell
// does not hold: the window does. So the window hands over each message's text (and what came
// before it) when it sees one this machine should deliver, and takes back each answer to seal and
// post as the agent. Everything in between is the same relay as a signed-out chat's: the provider's
// webhook or MCP event, the claim, and the reply sealed to this machine's key for the link.
//
// No chat text is written to disk here. Message text is kept in memory until it was sent, and an
// opened answer until the window posted it; the relay keeps the sealed answer until then, so a
// restart in between opens it again.
import {
  externalAgentGroupDeliveryKey,
  type ExternalAgentProvider,
} from '@adea-ai/api-client/external-agents'

import { EXTERNAL_AGENT_DEFAULT_NAMES } from '@adea-ai/types'

import {
  createExternalAgentRelay,
  ExternalAgentRefusal,
  type ExternalAgentCloud,
  type ExternalAgentDeliveryView,
  type ExternalAgentGroup,
  type ExternalAgentLinkView,
  type ExternalAgentRelayOptions,
  orderExternalAgentParts,
  type ExternalAgentPartOrder,
} from './external-agents'
import type { ExternalAgentTables, StoredExternalDelivery } from './store'

type HistoryEntry = Readonly<{ role: 'person' | 'agent'; text: string; author?: string }>

/** What the window handed over for one delivery. */
/** File metadata the window knows about a message. The desktop finds the file itself to share it. */
export type ExternalAgentAttachmentMeta = Readonly<{
  name: string
  mimeType?: string
  sizeBytes?: number
  /** The artifact this machine published the file as; that file is read, never a path given here. */
  artifactId?: string
  /** The https link the file was published as. */
  reference?: string
}>

type HandedText = Readonly<{
  messageId: string
  text: string
  history: readonly HistoryEntry[]
  group?: ExternalAgentGroup
  attachments?: readonly ExternalAgentAttachmentMeta[]
}>

/** An answer opened here and waiting for the window to post it as the agent. */
export type HeldExternalReply = Readonly<{
  /** The relay's id for the sealed answer; acknowledged once the answer is in the chat. */
  relayReplyId: string
  agentId: string
  /** Present on claim-based replies; omitted on link-level posts. */
  channelId?: string
  /** The message it answers; omitted on link-level posts. */
  messageId?: string
  /** The agent's own id for its answer/post: the chat keeps one message per id. */
  replyId: string
  text: string
  /** Present on link-level posts (`assistant` or mirrored `user`). */
  role?: 'assistant' | 'user'
  /** True for link-level posts (`post` tool). */
  post?: boolean
  /** Multi-part ordering, kept on this machine and not sent to the window. */
  part?: ExternalAgentPartOrder
  /** Answers a group's turn, which may have ended since. */
  group?: boolean
}>

type HeldEntry = HeldExternalReply &
  Readonly<{ workspaceId: string; connectionId: string; deliveryKey: string; late: boolean }>

/** Most text one handed-over message (with its history) may hold in memory. */
const TEXT_MAX = 64 * 1024
const HISTORY_MAX = 20

const workspacePath = (workspaceId: string) =>
  `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function createSignedInExternalAgents(
  options: Readonly<{
    tables: ExternalAgentTables
    cloud: () => ExternalAgentCloud | undefined
    openStream?: ExternalAgentRelayOptions['openStream']
    onRepliesWaiting?: (workspaceId: string) => void
    secrets: ExternalAgentRelayOptions['secrets']
    log?: (line: string) => void
    fetchImpl?: typeof fetch
    resultIndexPath?: string
    now?: () => Date
  }>
) {
  const { tables } = options
  /** Text the window handed over, by delivery key, until its delivery was sent. */
  const texts = new Map<string, HandedText>()
  /** Delivery keys holding each message's text, in hand-over order, for O(1) lookup. */
  const textKeysByMessage = new Map<string, Set<string>>()
  const held = new Map<string, HeldEntry>()

  const rememberText = (deliveryKey: string, text: HandedText) => {
    texts.set(deliveryKey, text)
    const keys = textKeysByMessage.get(text.messageId) ?? new Set<string>()
    keys.add(deliveryKey)
    textKeysByMessage.set(text.messageId, keys)
  }
  const forgetText = (deliveryKey: string) => {
    const text = texts.get(deliveryKey)
    if (!text) return
    texts.delete(deliveryKey)
    const keys = textKeysByMessage.get(text.messageId)
    if (!keys) return
    keys.delete(deliveryKey)
    if (!keys.size) textKeysByMessage.delete(text.messageId)
  }

  /** A message's text is the same for every agent of a group it was handed over to. */
  const handed = (messageId: string) => {
    const keys = textKeysByMessage.get(messageId)
    if (!keys) return undefined
    for (const deliveryKey of keys) {
      const text = texts.get(deliveryKey)
      if (text) return text
    }
    return undefined
  }

  const workspaceOf = (agentId: string) => tables.externalLink(agentId)?.workspaceId

  /** Text is dropped once its delivery is no longer waiting to be sent. */
  const prune = () => {
    for (const deliveryKey of texts.keys()) {
      const delivery = tables.externalDelivery(deliveryKey)
      if (delivery && delivery.state !== 'queued') forgetText(deliveryKey)
    }
    for (const [replyId, entry] of held) {
      if (tables.externalLink(entry.agentId)?.state === 'revoked') held.delete(replyId)
    }
  }

  /** One delivery moved on: only its hand-over text can be dropped; the rest still wait. */
  const pruneDelivery = (delivery: StoredExternalDelivery) => {
    if (delivery.state !== 'queued') forgetText(delivery.deliveryKey)
  }

  const relay = createExternalAgentRelay({
    store: tables,
    cloud: options.cloud,
    ...(options.openStream ? { openStream: options.openStream } : {}),
    secrets: options.secrets,
    holdReplies: true,
    ...(options.log ? { log: options.log } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.resultIndexPath ? { resultIndexPath: options.resultIndexPath } : {}),
    ...(options.now ? { now: options.now } : {}),
    workspaceId: (agentId) => workspaceOf(agentId) ?? '',
    canSend: (delivery) => delivery.purpose === 'ping' || texts.has(delivery.deliveryKey),
    // The agent is made in the workspace and bound to the link there, so Adea shows it as linked
    // and lets this person post its answers.
    createAgent: async ({ label, connectionId, workspaceId }) => {
      const cloud = options.cloud()
      if (!cloud || !workspaceId) throw new ExternalAgentRefusal(409, 'sign_in_required')
      const created = await cloud('POST', `${workspacePath(workspaceId)}/external-agent-bindings`, {
        connectionId,
        name: label,
      }).catch(() => undefined)
      if (!created) throw new ExternalAgentRefusal(503, 'relay_unavailable')
      if (created.status === 403) throw new ExternalAgentRefusal(403, 'forbidden')
      const agent = isRecord(created.body) && isRecord(created.body.agent) ? created.body.agent : {}
      if (created.status !== 201 || typeof agent.id !== 'string')
        throw new ExternalAgentRefusal(503, 'relay_unavailable')
      return agent.id
    },
    nameAgent: async (link, name) => {
      const cloud = options.cloud()
      if (!cloud || !link.workspaceId) return
      const path = `${workspacePath(link.workspaceId)}/agents/${encodeURIComponent(link.agentId)}`
      const { body } = await cloud('GET', path)
      const agent = isRecord(body) && isRecord(body.agent) ? body.agent : {}
      if (agent.name !== EXTERNAL_AGENT_DEFAULT_NAMES[link.provider]) return
      // Refused when the person changed the agent meanwhile: what they saved stands.
      await cloud('PATCH', `${path}/presentation`, { expectedRevision: agent.revision, name })
    },
    onSetUp: async (link) => {
      const cloud = options.cloud()
      if (!cloud || !link.workspaceId) return
      await cloud(
        'POST',
        `${workspacePath(link.workspaceId)}/external-agent-bindings/${encodeURIComponent(link.agentId)}/setup`,
        {}
      ).catch(() => undefined)
    },
    messageText: async (messageId) => handed(messageId)?.text,
    messageAttachments: async (messageId) => handed(messageId)?.attachments,
    history: async (_channelId, messageId) => [...(handed(messageId)?.history ?? [])],
    group: (_channelId, messageId) => (messageId ? handed(messageId)?.group : undefined),
    appendReply: (delivery: StoredExternalDelivery, text, replyId, kept) => {
      const workspaceId = workspaceOf(delivery.agentId)
      if (
        !kept ||
        !workspaceId ||
        !delivery.channelId ||
        !delivery.messageId ||
        tables.externalLink(delivery.agentId)?.state === 'revoked'
      )
        return
      held.set(kept.relayReplyId, {
        relayReplyId: kept.relayReplyId,
        workspaceId,
        connectionId: delivery.connectionId,
        deliveryKey: delivery.deliveryKey,
        late: kept.late,
        agentId: delivery.agentId,
        channelId: delivery.channelId,
        messageId: delivery.messageId,
        replyId,
        text,
        ...(delivery.deliveryKey === delivery.messageId ? {} : { group: true }),
        ...(kept.part ? { part: kept.part } : {}),
      })
      options.onRepliesWaiting?.(workspaceId)
    },
    appendPost: (link, text, replyId, role, kept) => {
      const workspaceId = link.workspaceId
      if (!kept || !workspaceId || tables.externalLink(link.agentId)?.state === 'revoked') return
      held.set(kept.relayReplyId, {
        relayReplyId: kept.relayReplyId,
        workspaceId,
        connectionId: link.connectionId,
        deliveryKey: '',
        late: false,
        agentId: link.agentId,
        replyId,
        text,
        role,
        post: true,
        ...(kept.part ? { part: kept.part } : {}),
      })
      options.onRepliesWaiting?.(workspaceId)
    },
    onChange: (_channelId, delivery) => (delivery ? pruneDelivery(delivery) : prune()),
  })

  /** A link of this workspace's, or a refusal that discloses nothing about another's. */
  const linkIn = (workspaceId: string, agentId: string) => {
    const link = tables.externalLink(agentId)
    if (!link || link.workspaceId !== workspaceId) throw new ExternalAgentRefusal(404, 'not_found')
    return link
  }

  /** Records and sends one hand-over; a repeat answers what became of the first. */
  const handOver = (
    workspaceId: string,
    agentId: string,
    channelId: string,
    deliveryKey: string,
    message: HandedText
  ): ExternalAgentDeliveryView => {
    const link = linkIn(workspaceId, agentId)
    if (link.state === 'revoked') throw new ExternalAgentRefusal(409, 'external_agent_revoked')
    const { messageId, text } = message
    let kept = message.history.slice(-HISTORY_MAX)
    const size = () => text.length + kept.reduce((total, entry) => total + entry.text.length, 0)
    while (kept.length && size() > TEXT_MAX) kept = kept.slice(1)
    if (size() > TEXT_MAX) throw new ExternalAgentRefusal(413, 'message_too_large')
    const existing = tables.externalDelivery(deliveryKey)
    if (
      existing &&
      (existing.connectionId !== link.connectionId ||
        existing.agentId !== agentId ||
        existing.channelId !== channelId ||
        existing.messageId !== messageId)
    )
      throw new ExternalAgentRefusal(409, 'external_agent_delivery_conflict')
    if (!existing || existing.state === 'queued')
      rememberText(deliveryKey, { ...message, history: kept })
    if (existing) {
      if (existing.state === 'queued') relay.sendNow()
      return {
        messageId: existing.messageId,
        state: existing.state,
        failureCode: existing.failureCode,
        late: existing.late,
      }
    }
    const delivery = relay.deliver(agentId, channelId, messageId, deliveryKey)
    relay.sendNow()
    return delivery
  }

  return {
    /** This machine's links in a workspace. */
    list(workspaceId: string): ExternalAgentLinkView[] {
      return tables
        .externalLinks()
        .filter((link) => link.workspaceId === workspaceId)
        .map((link) => relay.view(link.agentId)!)
    },
    view(workspaceId: string, agentId: string): ExternalAgentLinkView {
      linkIn(workspaceId, agentId)
      return relay.view(agentId)!
    },
    connect: (
      workspaceId: string,
      input: Readonly<{ provider: ExternalAgentProvider; label: string }>
    ) => relay.connect({ ...input, workspaceId }),
    fileSharing(workspaceId: string, agentId: string): boolean {
      linkIn(workspaceId, agentId)
      return relay.fileSharing(agentId)
    },

    async setFileSharing(workspaceId: string, agentId: string, enabled: boolean) {
      linkIn(workspaceId, agentId)
      return relay.setFileSharing(agentId, enabled)
    },

    async saveWebhook(
      workspaceId: string,
      agentId: string,
      webhook: Readonly<{ url: string; key: string }>
    ) {
      linkIn(workspaceId, agentId)
      return relay.saveWebhook(agentId, webhook)
    },
    connector(workspaceId: string, agentId: string) {
      linkIn(workspaceId, agentId)
      return relay.connector(agentId)
    },
    async renewConnector(workspaceId: string, agentId: string) {
      linkIn(workspaceId, agentId)
      return relay.renewConnector(agentId)
    },
    ping(workspaceId: string, agentId: string) {
      linkIn(workspaceId, agentId)
      return relay.ping(agentId)
    },
    async unlink(workspaceId: string, agentId: string) {
      linkIn(workspaceId, agentId)
      const revoked = await relay.revoke(agentId)
      prune()
      return revoked
    },

    /**
     * Hands a person's message in the agent's chat to it, with its text: once per message. A
     * message still waiting (this machine restarted) takes its text again and goes.
     */
    deliver(
      workspaceId: string,
      agentId: string,
      channelId: string,
      messageId: string,
      text: string,
      history: readonly HistoryEntry[],
      attachments?: readonly ExternalAgentAttachmentMeta[]
    ): ExternalAgentDeliveryView {
      try {
        return handOver(workspaceId, agentId, channelId, messageId, {
          messageId,
          text,
          history,
          ...(attachments?.length ? { attachments } : {}),
        })
      } catch (error) {
        // Recorded as not delivered: the window hands out messages in order, so one that is only
        // refused would hold back every message after it.
        if (error instanceof ExternalAgentRefusal && error.status === 413)
          return relay.refuse(agentId, channelId, messageId, 'MESSAGE_TOO_LARGE')
        throw error
      }
    },

    /**
     * The same for a group message that asks the agent (#388): once per message and agent, in a
     * conversation of the group's own, with who is in it and who said what.
     */
    deliverToGroup(
      workspaceId: string,
      agentId: string,
      channelId: string,
      messageId: string,
      text: string,
      history: readonly HistoryEntry[],
      group: ExternalAgentGroup,
      attachments?: readonly ExternalAgentAttachmentMeta[]
    ): ExternalAgentDeliveryView {
      const key = externalAgentGroupDeliveryKey(messageId, agentId)
      return handOver(workspaceId, agentId, channelId, key, {
        messageId,
        text,
        history,
        group,
        ...(attachments?.length ? { attachments } : {}),
      })
    },

    /** Which of a workspace's messages this machine already handed out, and what became of them. */
    deliveries(workspaceId: string, channelId: string, limit = 50) {
      const deliveries = relay.deliveries(channelId, limit)
      const owner = tables.channelExternalDeliveries(channelId, 1)[0]
      return owner && workspaceOf(owner.agentId) === workspaceId ? deliveries : []
    },

    /** Current transient working status for a chat's external agent in this workspace, if any. */
    workingStatus(workspaceId: string, channelId: string) {
      const owner = tables.channelExternalDeliveries(channelId, 1)[0]
      if (!owner || workspaceOf(owner.agentId) !== workspaceId) return undefined
      return relay.workingStatus(channelId, owner.agentId)
    },

    /** Re-queues a failed delivery in this workspace under its original messageId. */
    retry(workspaceId: string, channelId: string, messageId: string): ExternalAgentDeliveryView {
      const delivery = tables
        .channelExternalDeliveries(channelId, 50)
        .find((entry) => entry.messageId === messageId && entry.purpose === 'message')
      if (!delivery || workspaceOf(delivery.agentId) !== workspaceId)
        throw new ExternalAgentRefusal(404, 'not_found')
      return relay.retry(channelId, messageId, { send: texts.has(delivery.deliveryKey) })
    },

    /** Answers and link posts opened here that the window has yet to post. */
    held(workspaceId: string): HeldExternalReply[] {
      const waiting = [...held.values()].filter((entry) => entry.workspaceId === workspaceId)
      return orderExternalAgentParts(waiting, (entry) => entry.part).map(
        ({
          workspaceId: _workspace,
          connectionId: _connection,
          deliveryKey: _key,
          late: _late,
          part: _part,
          ...reply
        }) => reply
      )
    },

    /** The window posted a held answer or link post: the relay drops it. */
    async acknowledge(workspaceId: string, relayReplyId: string) {
      const entry = held.get(relayReplyId)
      if (!entry || entry.workspaceId !== workspaceId) return
      held.delete(relayReplyId)
      if (entry.post) {
        await relay.acknowledgePost(entry.connectionId, relayReplyId)
        return
      }
      forgetText(entry.deliveryKey)
      await relay.acknowledge(entry.deliveryKey, relayReplyId, entry.late)
    },

    /** The group no longer takes a held answer: it is dropped here and at the relay, never posted. */
    async discard(workspaceId: string, relayReplyId: string) {
      const entry = held.get(relayReplyId)
      if (!entry || entry.workspaceId !== workspaceId) return
      held.delete(relayReplyId)
      if (entry.post) {
        await relay.acknowledgePost(entry.connectionId, relayReplyId)
        return
      }
      forgetText(entry.deliveryKey)
      const stamp = (options.now?.() ?? new Date()).toISOString()
      if (tables.externalDelivery(entry.deliveryKey)?.state !== 'answered')
        tables.updateExternalDelivery(entry.deliveryKey, { state: 'cancelled' }, stamp)
      await relay.acknowledge(entry.deliveryKey, relayReplyId, entry.late)
    },

    tick: relay.tick,
    start: relay.start,
    stop: relay.stop,
  }
}

import { createHash, randomBytes } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'

import type { LocalAgentStore } from '../store'
import { ChannelError, type ChannelTransport, type OpenChannelSocket } from './channel-transport'
import type {
  ChannelBinding,
  ChannelProvider,
  MessagingActivity,
  MessagingBinding,
  TelegramBinding,
} from './contract'
import { createDiscordTransport } from './discord'
import { type GatewayMessage, reachedActivity, runChannelBinding } from './gateway'
import { createSlackTransport } from './slack'
import { createTelegramTransport, type PrivateMessage, TelegramError } from './telegram'

const MESSAGE_MAX_AGE_MS = 60 * 60 * 1000
const PAIRING_MAX_AGE_MS = 10 * 60 * 1000
const MAX_BINDINGS = 8

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export class MessagingRefusal extends Error {
  constructor(
    readonly code:
      | 'binding_conflict'
      | 'agent_unavailable'
      | 'binding_not_found'
      | 'credential_store_unavailable'
  ) {
    super(code)
    this.name = 'MessagingRefusal'
  }
}

/** What a Slack or Discord connection needs: the bot token, and Slack's app-level token. */
export type ChannelCredentials = Readonly<{ token: string; appToken?: string }>

export type WorkerResult =
  | Readonly<{ state: 'answer'; text: string }>
  | Readonly<{ state: 'offline' }>
  | Readonly<{ state: 'waiting_for_reply' }>
  | Readonly<{ state: 'policy_blocked' }>
  /** The agent has no model to answer with. `expired`: this message can no longer be answered. */
  | Readonly<{ state: 'model_needed'; expired: boolean }>
  /** The message waited too long to start; a later one can still be answered. */
  | Readonly<{ state: 'expired' }>

type ConnectorOptions = Readonly<{
  store: LocalAgentStore
  /**
   * The owner whose connections run now (this computer's own workspace, or one account's signed-in
   * workspace); undefined while it is not known. Every other owner's rows are invisible.
   */
  workspaceId: () => string | undefined
  eligible: (agentId: string) => boolean
  /** Admits one text as a canonical Pi turn of the bound agent (keyed by binding and message). */
  run: (
    binding: MessagingBinding,
    message: PrivateMessage | GatewayMessage,
    signal: AbortSignal
  ) => Promise<WorkerResult>
  secrets: {
    get: (id: string) => string | undefined
    set: (id: string, token: string) => void
    delete: (id: string) => void
    /** Where the store answers later (Linux): resolves once it holds every change. */
    flushed?: () => Promise<void>
  }
  fetchImpl?: typeof fetch
  /** Slack Socket Mode and the Discord Gateway; a test stands in for the network here. */
  openSocket?: OpenChannelSocket
  now?: () => number
}>

export function createMessagingConnector(options: ConnectorOptions) {
  const { store, secrets } = options
  const now = options.now ?? Date.now
  const workers = new Map<string, AbortController>()
  let open = true

  function binding(id: string) {
    const current = store.messagingBinding(id)
    return current?.workspaceId === options.workspaceId() ? current : undefined
  }

  function channelBinding(id: string) {
    const current = store.messagingChannelBinding(id)
    return current?.workspaceId === options.workspaceId() ? current : undefined
  }

  function list() {
    return store.messagingBindings().filter((row) => row.workspaceId === options.workspaceId())
  }

  function channelList() {
    return store
      .messagingChannelBindings()
      .filter((row) => row.workspaceId === options.workspaceId())
  }

  function activity(id: string, state: MessagingActivity) {
    if (binding(id) || channelBinding(id)) store.saveMessagingActivity(id, state)
  }

  function channelCredentials(id: string): ChannelCredentials | undefined {
    try {
      const parsed = JSON.parse(secrets.get(id) ?? 'null') as ChannelCredentials | null
      return typeof parsed?.token === 'string' ? parsed : undefined
    } catch {
      return undefined
    }
  }

  function transport(provider: ChannelProvider, credentials: ChannelCredentials): ChannelTransport {
    return provider === 'slack'
      ? createSlackTransport(
          { token: credentials.token, appToken: credentials.appToken ?? '' },
          options.fetchImpl,
          options.openSocket
        )
      : createDiscordTransport(credentials.token, options.fetchImpl, options.openSocket)
  }

  function advance(row: TelegramBinding, messageId: number, state?: MessagingActivity) {
    const current = binding(row.id)
    if (!current || current.lastMessageId >= messageId) return
    store.transaction(() => {
      store.updateMessagingBinding({
        ...current,
        lastMessageId: messageId,
        provedAt: state === 'ready' ? now() : current.provedAt,
      })
      store.pruneMessagingReceipts(row.id, messageId)
      if (state) activity(row.id, state)
    })
  }

  async function handle(
    id: string,
    api: ReturnType<typeof createTelegramTransport>,
    message: PrivateMessage,
    signal: AbortSignal
  ): Promise<boolean> {
    signal.throwIfAborted()
    const row = binding(id)
    if (
      !row ||
      !row.read ||
      !options.eligible(row.agentId) ||
      message.messageId <= row.lastMessageId
    )
      return true
    const age = now() - message.sentAtSeconds * 1000
    if (!row.chatId) {
      if (
        now() - row.createdAt <= PAIRING_MAX_AGE_MS &&
        age >= -30_000 &&
        message.sentAtSeconds * 1000 + 1000 > row.createdAt &&
        message.text?.startsWith('/start ') &&
        digest(message.text.slice('/start '.length)) === row.pairingDigest
      ) {
        store.transaction(() => {
          store.updateMessagingBinding({
            ...row,
            chatId: message.chatId,
            senderId: message.senderId,
            pairingDigest: null,
            lastMessageId: message.messageId,
          })
          activity(id, 'waiting_for_reply')
        })
      }
      return true
    }
    if (row.chatId !== message.chatId || row.senderId !== message.senderId) return true
    if (
      age < -30_000 ||
      age >= MESSAGE_MAX_AGE_MS ||
      message.sentAtSeconds * 1000 + 1000 <= (row.acceptAfter ?? row.createdAt)
    ) {
      advance(row, message.messageId, 'expired')
      return true
    }
    if (!message.text) {
      advance(row, message.messageId, 'attachment_unsupported')
      return true
    }
    if (message.text.startsWith('/start')) {
      advance(row, message.messageId)
      return true
    }
    if (!row.post) {
      advance(row, message.messageId, 'paused')
      return true
    }
    const receipt = store.messagingReceipt(id, message.messageId)
    if (receipt?.state === 'sending') {
      // Telegram does not accept an idempotency key for sendMessage. A crash after an attempted
      // send can leave an unknown outcome. Never send the same result again automatically.
      advance(row, message.messageId, 'delivery_uncertain')
      return true
    }
    store.saveMessagingReceipt({ bindingId: id, messageId: message.messageId, state: 'received' })
    const result = await options.run(row, message, signal)
    signal.throwIfAborted()
    const latest = binding(id)
    if (!latest?.read || !latest.post || !options.eligible(row.agentId)) return true
    if (result.state === 'offline' || result.state === 'waiting_for_reply') {
      activity(id, result.state)
      return false
    }
    if (result.state === 'model_needed' && !result.expired) {
      activity(id, 'model_needed')
      return false
    }
    if (result.state !== 'answer') {
      advance(latest, message.messageId, result.state)
      return true
    }
    if (now() - message.sentAtSeconds * 1000 >= MESSAGE_MAX_AGE_MS) {
      advance(latest, message.messageId, 'expired')
      return true
    }
    store.saveMessagingReceipt({ bindingId: id, messageId: message.messageId, state: 'sending' })
    try {
      await api.reply(message, result.text, signal)
    } catch (error) {
      if (signal.aborted) return true
      if (error instanceof TelegramError && error.code === 'rate_limited') {
        store.saveMessagingReceipt({
          bindingId: id,
          messageId: message.messageId,
          state: 'received',
        })
        throw error
      }
      const outcome = error instanceof TelegramError ? error.code : 'unavailable'
      const state =
        outcome === 'refused'
          ? 'provider_refused'
          : outcome === 'token_rejected' || outcome === 'polling_conflict'
            ? outcome
            : 'delivery_uncertain'
      advance(latest, message.messageId, state)
      return true
    }
    if (!signal.aborted) advance(latest, message.messageId, 'ready')
    return true
  }

  /**
   * Links a bot once this computer's credential store holds its token; a store that refuses it
   * leaves no link behind. The row is written first, so a second link of the same bot or agent
   * meanwhile is a conflict.
   */
  async function link(row: MessagingBinding, token: string, insert: () => void) {
    const refuse = () => {
      store.removeMessagingBinding(row.id)
      stop(row.id)
      try {
        secrets.delete(row.id)
      } catch {
        // The store that refused the token has none to remove.
      }
      return new MessagingRefusal('credential_store_unavailable')
    }
    try {
      secrets.set(row.id, token)
    } catch {
      throw refuse()
    }
    try {
      insert()
    } catch (error) {
      secrets.delete(row.id)
      throw error
    }
    try {
      await secrets.flushed?.()
    } catch {
      throw refuse()
    }
    // Signed out, or disconnected again, while the store answered: `start` runs what is left.
    if (binding(row.id) ?? channelBinding(row.id)) launch(row)
  }

  function launch(row: MessagingBinding) {
    if (!open || !row.read || workers.has(row.id)) return
    const job = new AbortController()
    workers.set(row.id, job)
    const work = row.provider === 'telegram' ? poll(row.id, job.signal) : listen(row, job.signal)
    void work
      .catch(() => {
        if (!job.signal.aborted) activity(row.id, 'offline')
      })
      .finally(() => {
        if (workers.get(row.id) === job) workers.delete(row.id)
      })
  }

  async function poll(id: string, signal: AbortSignal) {
    const token = secrets.get(id)
    if (!token) {
      activity(id, 'token_rejected')
      return
    }
    const api = createTelegramTransport(token, options.fetchImpl)
    const expected = binding(id)
    if (!expected) return
    let verified = false
    let offset: number | undefined
    let pending: PrivateMessage | undefined
    while (!signal.aborted) {
      const latest = binding(id)
      if (!latest?.read || !options.eligible(latest.agentId)) break
      if (!latest.chatId && now() - latest.createdAt > PAIRING_MAX_AGE_MS) {
        activity(id, 'expired')
        break
      }
      try {
        if (!verified) {
          const bot = await api.verify(signal)
          if (bot.id !== expected.botId) {
            activity(id, 'token_rejected')
            return
          }
          verified = true
        }
        if (pending && !(await handle(id, api, pending, signal))) {
          await setTimeout(2000, undefined, { signal })
          continue
        }
        pending = undefined
        const updates = await api.poll(offset, signal)
        signal.throwIfAborted()
        const current = binding(id)
        const reached =
          current && reachedActivity(store.messagingActivity(id), current, current.chatId !== null)
        if (reached) activity(id, reached)
        for (const update of updates) {
          if (offset !== undefined && update.id < offset) continue
          if (update.message && !(await handle(id, api, update.message, signal))) {
            pending = update.message
            offset = update.id + 1
            break
          }
          offset = update.id + 1
        }
        // Telegram can assign a fresh random update ID after a week without updates.
        if (!updates.length) offset = undefined
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof TelegramError) {
          switch (error.code) {
            case 'token_rejected':
            case 'polling_conflict':
              activity(id, error.code)
              return
            case 'refused':
              activity(id, 'provider_refused')
              return
            case 'rate_limited':
              activity(id, 'rate_limited')
              await setTimeout(Math.min(2_147_000, error.retryAfterSeconds) * 1000, undefined, {
                signal,
              })
              continue
          }
        }
        activity(id, 'offline')
        await setTimeout(5000, undefined, { signal })
      }
    }
  }

  async function listen(row: ChannelBinding, signal: AbortSignal) {
    const credentials = channelCredentials(row.id)
    if (!credentials) {
      activity(row.id, 'token_rejected')
      return
    }
    let api: ChannelTransport
    try {
      api = transport(row.provider, credentials)
    } catch {
      activity(row.id, 'token_rejected')
      return
    }
    for (;;) {
      try {
        await runChannelBinding(
          row.id,
          api,
          {
            store,
            binding: channelBinding,
            eligible: options.eligible,
            activity,
            digest,
            run: (current, message, work) => options.run(current, message, work),
            now,
          },
          signal
        )
        return
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ChannelError && error.code !== 'unavailable') {
          activity(
            row.id,
            error.code === 'refused'
              ? 'provider_refused'
              : error.code === 'rate_limited'
                ? 'rate_limited'
                : error.code
          )
          if (error.code !== 'rate_limited') return
          await setTimeout(Math.max(1, error.retryAfterSeconds) * 1000, undefined, { signal })
          continue
        }
        // The provider could not be reached to verify the bot: try again shortly.
        activity(row.id, 'offline')
        await setTimeout(5000, undefined, { signal })
      }
    }
  }

  function stop(id: string) {
    const worker = workers.get(id)
    workers.delete(id)
    worker?.abort()
  }

  return {
    close() {
      open = false
      for (const id of workers.keys()) stop(id)
    },
    start() {
      for (const row of list()) launch(row)
      for (const row of channelList()) launch(row)
    },
    /** Stops every connection; `start` runs the current owner's again. */
    stopAll() {
      for (const id of workers.keys()) stop(id)
    },
    list(agentId: string) {
      return [
        ...list()
          .filter((row) => row.agentId === agentId)
          .map((row) => ({
            id: row.id,
            provider: row.provider,
            username: row.username,
            read: row.read,
            post: row.post,
            paired: row.chatId !== null,
            provedAt: row.provedAt,
            activity: store.messagingActivity(row.id),
          })),
        ...channelList()
          .filter((row) => row.agentId === agentId)
          .map((row) => ({
            id: row.id,
            provider: row.provider,
            username: row.account.name,
            ...(row.teamName ? { team: row.teamName } : {}),
            read: row.read,
            post: row.post,
            paired: row.conversationId !== null,
            provedAt: row.provedAt,
            activity: store.messagingActivity(row.id),
          })),
        // Nothing runs one whose record is damaged, but the person can disconnect it.
        ...store.damagedMessagingBindings(agentId).map((row) => ({
          ...row,
          username: '',
          read: false,
          post: false,
          paired: false,
          provedAt: null,
          activity: 'damaged' as const,
        })),
      ]
    },
    async connect(agentId: string, token: string, authorized: () => boolean) {
      const owner = options.workspaceId()
      if (!owner || !authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const api = createTelegramTransport(token, options.fetchImpl)
      const bot = await api.verify(AbortSignal.timeout(15_000))
      // Signing out or switching account while the provider answered ends the attempt.
      if (options.workspaceId() !== owner || !authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const rows = list()
      if (
        rows.length + channelList().length >= MAX_BINDINGS ||
        // One bot has one owner on this computer, whoever is signed in now.
        store.messagingBindings().some((row) => row.agentId === agentId || row.botId === bot.id)
      )
        throw new MessagingRefusal('binding_conflict')
      const code = randomBytes(24).toString('base64url')
      const row: TelegramBinding = {
        id: crypto.randomUUID(),
        provider: 'telegram',
        workspaceId: owner,
        agentId,
        botId: bot.id,
        username: bot.username,
        chatId: null,
        senderId: null,
        read: true,
        post: true,
        pairingDigest: digest(code),
        createdAt: now(),
        lastMessageId: 0,
        provedAt: null,
      }
      await link(row, token, () => store.insertMessagingBinding(row))
      return { id: row.id, link: `https://t.me/${row.username}?start=${code}` }
    },
    /**
     * Links a Slack or Discord bot to an agent. The bot is checked first (scopes, privacy); the
     * returned code, sent by the person in a direct message to the bot, authorizes exactly that
     * conversation and that person. Nothing else reaches the agent.
     */
    async connectChannel(
      agentId: string,
      provider: ChannelProvider,
      credentials: ChannelCredentials,
      authorized: () => boolean
    ) {
      const owner = options.workspaceId()
      if (!owner || !authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const account = await transport(provider, credentials).verify(AbortSignal.timeout(15_000))
      // Signing out or switching account while the provider answered ends the attempt.
      if (options.workspaceId() !== owner || !authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const rows = channelList()
      if (
        rows.length + list().length >= MAX_BINDINGS ||
        store
          .messagingChannelBindings()
          .some(
            (row) =>
              row.provider === provider &&
              (row.agentId === agentId || row.account.id === account.id)
          )
      )
        throw new MessagingRefusal('binding_conflict')
      // Letters and digits only: a chat app may turn `_`, `*` or `--` into formatting.
      const code = randomBytes(12).toString('hex')
      const row: ChannelBinding = {
        id: crypto.randomUUID(),
        provider,
        workspaceId: owner,
        agentId,
        account: { id: account.id, name: account.name },
        teamId: account.teamId,
        teamName: account.teamName,
        conversationId: null,
        senderId: null,
        read: true,
        post: true,
        pairingDigest: digest(code),
        createdAt: now(),
        revision: 0,
        cursor: null,
        provedAt: null,
      }
      await link(
        row,
        JSON.stringify(
          provider === 'slack'
            ? { token: credentials.token, appToken: credentials.appToken }
            : { token: credentials.token }
        ),
        () => store.insertMessagingChannelBinding(row)
      )
      return {
        id: row.id,
        code,
        link: provider === 'discord' ? `https://discord.com/users/${account.id}` : null,
        invite: account.invite,
      }
    },
    /**
     * A new pairing link or code for a bot that is linked but not paired yet, using the tokens this
     * computer already keeps: the earlier one was lost or ran out. It replaces the earlier one.
     */
    async renew(agentId: string, id: string, authorized: () => boolean) {
      const unpaired = () => {
        const row = binding(id) ?? channelBinding(id)
        const paired = row?.provider === 'telegram' ? row.chatId !== null : row?.conversationId
        if (!row || row.agentId !== agentId || paired)
          throw new MessagingRefusal('binding_not_found')
        return row
      }
      let invite: string | null = null
      const before = unpaired()
      if (before.provider !== 'telegram') {
        const credentials = channelCredentials(id)
        if (!credentials) throw new ChannelError('token_rejected')
        const account = await transport(before.provider, credentials).verify(
          AbortSignal.timeout(15_000)
        )
        if (account.id !== before.account.id || account.teamId !== before.teamId)
          throw new ChannelError('token_rejected')
        invite = account.invite
      }
      if (!authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      // The person may have paired or disconnected while the provider answered.
      const row = unpaired()
      stop(id)
      const telegram = row.provider === 'telegram'
      const code = telegram
        ? randomBytes(24).toString('base64url')
        : randomBytes(12).toString('hex')
      const fresh = { read: true, post: true, pairingDigest: digest(code), createdAt: now() }
      if (telegram) store.updateMessagingBinding({ ...row, ...fresh })
      else store.updateMessagingChannelBinding({ ...row, ...fresh })
      activity(id, 'waiting_for_pairing')
      const next = binding(id) ?? channelBinding(id)
      if (next) launch(next)
      if (telegram) return { id, link: `https://t.me/${row.username}?start=${code}` }
      return {
        id,
        code,
        link: row.provider === 'discord' ? `https://discord.com/users/${row.account.id}` : null,
        invite,
      }
    },
    configure(agentId: string, id: string, read: boolean, post: boolean) {
      const row = binding(id) ?? channelBinding(id)
      if (!row || row.agentId !== agentId) throw new MessagingRefusal('binding_not_found')
      stop(id)
      const resuming = (read && !row.read) || (post && !row.post)
      const paired = row.provider === 'telegram' ? row.chatId !== null : row.conversationId !== null
      if (row.provider === 'telegram')
        store.updateMessagingBinding({
          ...row,
          read,
          post,
          ...(resuming ? { acceptAfter: now() } : {}),
        })
      else
        store.updateMessagingChannelBinding({
          ...row,
          read,
          post,
          ...(resuming ? { acceptAfter: now() } : {}),
        })
      activity(id, read && post ? (paired ? 'waiting_for_reply' : 'waiting_for_pairing') : 'paused')
      const next = binding(id) ?? channelBinding(id)
      if (next) launch(next)
    },
    revokeAgent(agentId: string) {
      const rows = [
        ...[...list(), ...channelList()].filter((item) => item.agentId === agentId),
        ...store.damagedMessagingBindings(agentId),
      ]
      // Every bot stops before any token is dropped: the credential store may refuse that.
      for (const row of rows) {
        store.removeMessagingBinding(row.id)
        stop(row.id)
      }
      for (const row of rows) secrets.delete(row.id)
    },
    revoke(agentId: string, id: string) {
      const row = binding(id) ?? channelBinding(id)
      if (
        row?.agentId !== agentId &&
        !store.damagedMessagingBindings(agentId).some((damaged) => damaged.id === id)
      )
        throw new MessagingRefusal('binding_not_found')
      store.removeMessagingBinding(id)
      stop(id)
      secrets.delete(id)
    },
  }
}

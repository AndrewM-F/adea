import { createHash, randomBytes } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'

import type { LocalAgentStore } from '../store'
import type { MessagingActivity, MessagingBinding } from './contract'
import { createTelegramTransport, type PrivateMessage, TelegramError } from './telegram'

const MESSAGE_MAX_AGE_MS = 60 * 60 * 1000
const PAIRING_MAX_AGE_MS = 10 * 60 * 1000
const MAX_BINDINGS = 8

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export class MessagingRefusal extends Error {
  constructor(readonly code: 'binding_conflict' | 'agent_unavailable' | 'binding_not_found') {
    super(code)
    this.name = 'MessagingRefusal'
  }
}

export type WorkerResult =
  | Readonly<{ state: 'answer'; text: string }>
  | Readonly<{ state: 'offline' }>
  | Readonly<{ state: 'waiting_for_reply' }>
  | Readonly<{ state: 'policy_blocked' }>

type ConnectorOptions = Readonly<{
  store: LocalAgentStore
  workspaceId: () => string
  eligible: (agentId: string) => boolean
  run: (
    binding: MessagingBinding,
    message: PrivateMessage,
    signal: AbortSignal
  ) => Promise<WorkerResult>
  secrets: {
    get: (id: string) => string | undefined
    set: (id: string, token: string) => void
    delete: (id: string) => void
  }
  fetchImpl?: typeof fetch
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

  function list() {
    return store.messagingBindings().filter((row) => row.workspaceId === options.workspaceId())
  }

  function activity(id: string, state: MessagingActivity) {
    if (binding(id)) store.saveMessagingActivity(id, state)
  }

  function advance(row: MessagingBinding, messageId: number, state?: MessagingActivity) {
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
    if (result.state === 'policy_blocked') {
      advance(latest, message.messageId, 'policy_blocked')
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

  function launch(row: MessagingBinding) {
    if (!open || !row.read || workers.has(row.id)) return
    const job = new AbortController()
    workers.set(row.id, job)
    void poll(row.id, job.signal)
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

  function stop(id: string) {
    const worker = workers.get(id)
    workers.delete(id)
    worker?.abort()
  }

  return {
    start() {
      for (const row of list()) launch(row)
    },
    close() {
      open = false
      for (const id of workers.keys()) stop(id)
    },
    list(agentId: string) {
      return list()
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
        }))
    },
    async connect(agentId: string, token: string, authorized: () => boolean) {
      if (!authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const api = createTelegramTransport(token, options.fetchImpl)
      const bot = await api.verify(AbortSignal.timeout(15_000))
      if (!authorized() || !options.eligible(agentId) || !open)
        throw new MessagingRefusal('agent_unavailable')
      const rows = list()
      if (
        rows.length >= MAX_BINDINGS ||
        rows.some((row) => row.agentId === agentId || row.botId === bot.id)
      )
        throw new MessagingRefusal('binding_conflict')
      const code = randomBytes(24).toString('base64url')
      const row: MessagingBinding = {
        id: crypto.randomUUID(),
        provider: 'telegram',
        workspaceId: options.workspaceId(),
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
      secrets.set(row.id, token)
      try {
        store.insertMessagingBinding(row)
      } catch (error) {
        secrets.delete(row.id)
        throw error
      }
      launch(row)
      return { id: row.id, link: `https://t.me/${row.username}?start=${code}` }
    },
    configure(agentId: string, id: string, read: boolean, post: boolean) {
      const row = binding(id)
      if (!row || row.agentId !== agentId) throw new MessagingRefusal('binding_not_found')
      stop(id)
      const resuming = (read && !row.read) || (post && !row.post)
      const next = { ...row, read, post, ...(resuming ? { acceptAfter: now() } : {}) }
      store.updateMessagingBinding(next)
      activity(
        id,
        read && post ? (row.chatId ? 'waiting_for_reply' : 'waiting_for_pairing') : 'paused'
      )
      launch(next)
    },
    revokeAgent(agentId: string) {
      for (const row of list().filter((item) => item.agentId === agentId)) {
        store.removeMessagingBinding(row.id)
        stop(row.id)
        secrets.delete(row.id)
      }
    },
    revoke(agentId: string, id: string) {
      const row = binding(id)
      if (!row || row.agentId !== agentId) throw new MessagingRefusal('binding_not_found')
      store.removeMessagingBinding(id)
      stop(id)
      secrets.delete(id)
    },
  }
}

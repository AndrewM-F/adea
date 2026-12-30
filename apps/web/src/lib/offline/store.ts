import type { ConversationSurface } from '@adea-ai/workspace-ui/conversation-surface'

import {
  isDatabaseReplaced,
  openDatabase,
  type Database,
  type DatabaseChange,
  type DatabaseGeneration,
} from './database'
import { OFFLINE_DATABASE, OFFLINE_LOCK, OFFLINE_STORES } from './names'

/**
 * What one signed-in account keeps in this browser to work without a network (adea#432): the
 * server's last answers, unsent messages and drafts. Everything is sealed with AES-GCM under a key
 * the browser will not export, and bound to its record and to the account, so a record cannot be
 * read from a copied file, moved to another place or opened for someone else. Message bodies stay
 * sealed inside the answers too, as Adea sent them.
 *
 * It opens for its owner only. `confirm` names who the server says is signed in: another account
 * deletes everything, and nothing is kept before it. `lock` closes it until the next `confirm`.
 *
 * A page belongs to the first account it opened for. Once another person is signed in, what that
 * page still shows or holds in memory is never kept for them: it has to load again.
 */

/** An answer not refreshed for this long is dropped, and so is a store nobody signed in to. */
const KEEP_MS = 30 * 24 * 60 * 60_000
/** One answer, and all of them together, in characters of JSON. */
const ANSWER_LIMIT = 1_500_000
const ANSWERS_LIMIT = 20_000_000
/** An answer that did not change is not written again within this. */
const REWRITE_MS = 60_000
/** While a sign-in page keeps the store closed, the server is asked again this often. */
const ASK_AGAIN_MS = 10_000
/** An unsent message this old is given back as a draft instead of being sent. */
export const OUTBOX_LIFETIME_MS = 24 * 60 * 60_000
const OUTBOX_LIMIT = 50

type Vault = Readonly<{ owner: string; key: CryptoKey; confirmedAt: number }>
type Sealed = Readonly<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }>
type AnswerIndex = Record<string, Readonly<{ savedAt: number; size: number }>>

export type KeptAnswer = Readonly<{ body: string; savedAt: number }>

/** A composer's message and the model choices it was sent with. */
export type Submission = Omit<
  NonNullable<Parameters<typeof ConversationSurface>[0]['initialSubmission']>,
  'channelId'
>

/** A message typed without a network, bound to its conversation and the machine it was for. */
export type UnsentMessage = Submission &
  Readonly<{
    workspaceId: string
    channelId: string
    /** The machine chosen when it was written; null when none was known. */
    machineId: string | null
    queuedAt: number
  }>

export type OfflineStore = ReturnType<typeof createOfflineStore>

/**
 * What `confirm` found: this account's own store, none yet, another person's (now deleted), or that
 * this page belongs to another account and has to load again.
 */
export type Confirmation = 'own' | 'new' | 'replaced' | 'other-page'

/** Forgets these answers and names the ones given, in the index as it is by then. */
const reindex = (dropped: readonly string[], kept: AnswerIndex = {}): DatabaseChange => ({
  store: 'meta',
  key: 'answers',
  update: (index) => {
    const next = { ...(index as AnswerIndex | undefined), ...kept }
    for (const path of dropped) delete next[path]
    return next
  },
})

export function createOfflineStore(
  options: Readonly<{
    database?: Database
    now?: () => number
    /** Who the server says is signed in; `undefined` when it cannot be reached. */
    owner?: () => Promise<string | null | undefined>
    /** An unsent message was added or taken away. */
    onOutbox?: () => void
  }> = {}
) {
  const database = options.database ?? openDatabase(OFFLINE_DATABASE, OFFLINE_STORES)
  const now = options.now ?? Date.now
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  /** The account the server named since this page loaded. */
  let confirmed: string | undefined
  /** The account this page shows, from the first time the store opened. */
  let shown: string | undefined
  /** The session ended while this page was open: nothing opens until the server names someone. */
  let closed = false
  let asked: Readonly<{ at: number; owner: Promise<string | null | undefined> }> | undefined
  let swept = false
  /** What this tab kept last, and when: a later time in the index is another tab’s answer. */
  const lastKept = new Map<string, KeptAnswer>()
  // One change at a time here; other tabs keep answers too, so the index is read for each change.
  let tail: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work)
    tail = result.catch(() => undefined)
    return result
  }

  const binding = (vault: Vault, store: string, key: string) =>
    encoder.encode(JSON.stringify([vault.owner, store, key]))

  async function seal(vault: Vault, store: string, key: string, value: unknown): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: binding(vault, store, key) },
      vault.key,
      encoder.encode(JSON.stringify(value))
    )
    return { iv, data }
  }

  async function open<T>(vault: Vault, store: string, key: string, sealed: Sealed): Promise<T> {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.iv, additionalData: binding(vault, store, key) },
      vault.key,
      sealed.data
    )
    return JSON.parse(decoder.decode(plain)) as T
  }

  /** The server's word on who is signed in, asked once for everything that waits on it. */
  function ask(): Promise<string | null | undefined> {
    if (!asked || now() - asked.at > ASK_AGAIN_MS)
      asked = { at: now(), owner: options.owner?.() ?? Promise.resolve(undefined) }
    return asked.owner
  }

  /** The key and its owner, or nothing while the store is closed, expired or someone else's. */
  async function opened(generation: DatabaseGeneration): Promise<Vault | undefined> {
    if (closed) return undefined
    const [kept, lockedValue] = await database.getMany([
      { store: 'meta', key: 'vault' },
      { store: 'meta', key: OFFLINE_LOCK },
    ])
    const vault = kept as Vault | undefined
    if (!vault || (shown !== undefined && vault.owner !== shown)) return undefined
    if (now() - vault.confirmedAt > KEEP_MS) return undefined
    // A sign-in page, in any tab, locks it: someone else may be about to sign in.
    const locked = lockedValue === true
    const owner = confirmed === undefined || locked ? await ask() : confirmed
    // Without the server, the last person it named may read on, unless a sign-in was started.
    if (closed || (owner === undefined ? locked : owner !== vault.owner)) return undefined
    if (locked) await database.put('meta', OFFLINE_LOCK, false, generation)
    shown = vault.owner
    return vault
  }

  /** As `opened`, but only once the server named the owner: nothing is written on a guess. */
  const writable = async (generation: DatabaseGeneration) =>
    confirmed === undefined ? undefined : opened(generation)

  async function answers(generation: DatabaseGeneration): Promise<AnswerIndex> {
    // Read before the index: an answer another tab keeps meanwhile is not taken for a lost one.
    const keys = swept ? [] : await database.keys('responses')
    const index = { ...(await database.get<AnswerIndex>('meta', 'answers')) }
    // An answer the index does not name can never expire, so it goes.
    const lost = keys.filter((key) => !index[key])
    await database.write(
      lost.map((key) => ({ store: 'responses', key, delete: true })),
      generation
    )
    swept = true
    return index
  }

  async function dropAnswers(
    match: (path: string, savedAt: number) => boolean,
    generation: DatabaseGeneration
  ): Promise<void> {
    const current = await answers(generation)
    const paths = Object.keys(current).filter((path) => match(path, current[path]!.savedAt))
    if (paths.length === 0) return
    for (const path of paths) lastKept.delete(path)
    await database.write(
      [
        ...paths.map((key): DatabaseChange => ({ store: 'responses', key, delete: true })),
        reindex(paths),
      ],
      generation
    )
  }

  async function readRecord<T>(
    store: string,
    key: string,
    generation: DatabaseGeneration = database.generation()
  ): Promise<T | undefined> {
    const vault = await opened(generation)
    const sealed = vault && (await database.get<Sealed>(store, key))
    if (!sealed) return undefined
    try {
      return await open<T>(vault, store, key, sealed)
    } catch {
      // Sealed for another place or under an older key: it can never open.
      try {
        await database.remove(store, key, generation)
      } catch (error) {
        if (!isDatabaseReplaced(error)) throw error
      }
      return undefined
    }
  }

  const store = {
    /** The server says who is signed in; `null` is nobody. */
    confirm: (owner: string | null): Promise<Confirmation> =>
      owner === null
        ? store.lock().then(() => (shown === undefined ? 'new' : 'other-page'))
        : inTurn(async () => {
            if (shown !== undefined && shown !== owner) {
              closed = true
              confirmed = undefined
              return 'other-page'
            }
            const generation = database.generation()
            const kept = await database.get<Vault>('meta', 'vault')
            const own = kept?.owner === owner && now() - kept.confirmedAt <= KEEP_MS
            const key = own
              ? kept.key
              : await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
                  'encrypt',
                  'decrypt',
                ])
            await database.write(
              [
                ...(own
                  ? []
                  : OFFLINE_STORES.map((name) => ({ store: name, clear: true as const }))),
                { store: 'meta', key: 'vault', value: { owner, key, confirmedAt: now() } },
                { store: 'meta', key: OFFLINE_LOCK, value: false },
              ],
              generation
            )
            confirmed = owner
            shown = owner
            closed = false
            await dropAnswers((_path, savedAt) => now() - savedAt > KEEP_MS, generation)
            if (own) return 'own'
            return kept && kept.owner !== owner ? 'replaced' : 'new'
          }),

    /**
     * The session ended or was revoked. The account's answers go at once; its unsent messages and
     * drafts wait, closed, for the same person to sign in again.
     */
    lock: (): Promise<void> =>
      inTurn(async () => {
        const generation = database.generation()
        confirmed = undefined
        closed = true
        asked = undefined
        lastKept.clear()
        // Someone who signed in since keeps theirs.
        const kept = await database.get<Vault>('meta', 'vault')
        if (shown !== undefined && kept && kept.owner !== shown) return
        await database.write(
          [
            { store: 'responses', clear: true },
            { store: 'meta', key: 'answers', delete: true },
            { store: 'meta', key: OFFLINE_LOCK, value: true },
          ],
          generation
        )
      }),

    /** Signing out: nothing stays, the key included. */
    purge: (): Promise<void> =>
      inTurn(async () => {
        const generation = database.generation()
        confirmed = undefined
        closed = true
        asked = undefined
        lastKept.clear()
        await database.write(
          OFFLINE_STORES.map((name) => ({ store: name, clear: true })),
          generation
        )
        await database.destroy(generation)
      }),

    readAnswer: async (path: string): Promise<KeptAnswer | undefined> => {
      const generation = database.generation()
      const answer = await readRecord<KeptAnswer>('responses', path, generation)
      return answer && now() - answer.savedAt <= KEEP_MS ? answer : undefined
    },

    /** Keeps an answer with its time in one step, the oldest making room for it. */
    saveAnswer: (path: string, body: string): Promise<void> =>
      inTurn(async () => {
        const generation = database.generation()
        if (body.length > ANSWER_LIMIT) return
        const vault = await writable(generation)
        if (!vault) return
        const current = await answers(generation)
        const mine = lastKept.get(path)
        if (
          mine?.body === body &&
          mine.savedAt === current[path]?.savedAt &&
          now() - mine.savedAt < REWRITE_MS
        )
          return
        const answer: KeptAnswer = { body, savedAt: now() }
        const sealed = await seal(vault, 'responses', path, answer)
        const put = async (limit: number) => {
          const added = { savedAt: answer.savedAt, size: body.length }
          const next: AnswerIndex = { ...current, [path]: added }
          const oldest = Object.keys(next)
            .filter((key) => key !== path)
            .toSorted((left, right) => next[left]!.savedAt - next[right]!.savedAt)
          let size = Object.values(next).reduce((sum, entry) => sum + entry.size, 0)
          const dropped: string[] = []
          while (size > limit && oldest.length > 0) {
            const key = oldest.shift()!
            size -= next[key]!.size
            dropped.push(key)
          }
          await database.write(
            [
              ...dropped.map((key): DatabaseChange => ({ store: 'responses', key, delete: true })),
              { store: 'responses', key: path, value: sealed },
              reindex(dropped, { [path]: added }),
            ],
            generation
          )
          for (const key of dropped) lastKept.delete(key)
          lastKept.set(path, answer)
        }
        // A device short of room refuses the write whole: try once more with half as much kept.
        const total = Object.values(current).reduce((sum, entry) => sum + entry.size, 0)
        await put(ANSWERS_LIMIT).catch(() => put(total / 2))
      }),

    /** How much is kept, in characters; nothing while the store is closed. */
    answersSize: (): Promise<number> =>
      inTurn(async () => {
        const generation = database.generation()
        if (!(await opened(generation))) return 0
        return Object.values(await answers(generation)).reduce((sum, { size }) => sum + size, 0)
      }),

    /** Forgets answers the server took back, such as a deleted conversation's. */
    dropAnswers: (match: (path: string) => boolean): Promise<void> =>
      inTurn(() => dropAnswers(match, database.generation())),

    readDraft: (conversation: string) =>
      readRecord<string>('drafts', conversation, database.generation()),

    saveDraft: (conversation: string, text: string): Promise<void> =>
      inTurn(async () => {
        const generation = database.generation()
        const vault = await opened(generation)
        if (!vault) return
        if (text)
          await database.put(
            'drafts',
            conversation,
            await seal(vault, 'drafts', conversation, text),
            generation
          )
        else await database.remove('drafts', conversation, generation)
      }),

    /** Keeps an unsent message under its own key. False when it could not be kept. */
    queue: (message: UnsentMessage): Promise<boolean> =>
      inTurn(async () => {
        const generation = database.generation()
        const vault = await opened(generation)
        const id = message.submission.idempotencyKey
        const waiting = await database.keys('outbox')
        if (!vault || (!waiting.includes(id) && waiting.length >= OUTBOX_LIMIT)) return false
        await database.put('outbox', id, await seal(vault, 'outbox', id, message), generation)
        options.onOutbox?.()
        return true
      }),

    /** Every unsent message, in the order they were written. */
    unsent: async (): Promise<UnsentMessage[]> => {
      const generation = database.generation()
      if (!(await opened(generation))) return []
      const messages = await Promise.all(
        (await database.keys('outbox')).map((id) =>
          readRecord<UnsentMessage>('outbox', id, generation)
        )
      )
      return messages
        .filter((message) => message !== undefined)
        .toSorted((left, right) => left.queuedAt - right.queuedAt)
    },

    /** The server has it, or the person took it back. */
    dequeue: (id: string): Promise<void> =>
      inTurn(async () => {
        const generation = database.generation()
        await database.remove('outbox', id, generation)
        options.onOutbox?.()
      }),
  }
  return store
}

/**
 * Whether an unsent message still goes out as written. An old one, or one for a machine that no
 * longer runs this workspace, is the person's to send again: it never moves to another machine.
 */
export function unsentVerdict(
  message: Pick<UnsentMessage, 'queuedAt' | 'machineId'>,
  machineId: string | null,
  now: number
): 'send' | 'expired' | 'machine-changed' {
  if (now - message.queuedAt > OUTBOX_LIFETIME_MS) return 'expired'
  return message.machineId !== null && message.machineId !== machineId ? 'machine-changed' : 'send'
}

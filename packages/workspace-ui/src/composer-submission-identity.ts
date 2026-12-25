import { ACCOUNT_STORAGE_OWNER_KEY, onAccountStorageCleared } from './account-storage'
import { keptSubmissionKeys } from './composer-keep'
import { createClientRequestId } from './request-id'

type Submission = {
  channelId: string
  bodyText: string
  artifactIds: readonly string[]
  mentions: readonly unknown[]
  submissionContext?: string
}
type RetainedKey = Readonly<{ signature: string; key: string }>

/** Tells one submission from another without holding the person's words: 53 bits and the length. */
function signatureOf(input: Submission): string {
  const text = JSON.stringify([
    input.channelId,
    input.bodyText,
    input.artifactIds,
    input.mentions,
    input.submissionContext ?? null,
  ])
  let high = 0xdeadbeef
  let low = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    high = Math.imul(high ^ code, 2654435761)
    low = Math.imul(low ^ code, 1597334677)
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909)
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909)
  return `${text.length}:${(4294967296 * (2097151 & low) + (high >>> 0)).toString(36)}`
}

/**
 * Retains a retry key for each conversation's current local submission; it grants no execution
 * authority. Keyed by conversation, so sending in one never costs another its retry. Keys live as long
 * as `retained` does.
 */
export function createComposerSubmissionIdentity(
  createKey: () => string,
  retained: Readonly<{
    get(channelId: string): RetainedKey | undefined
    set(channelId: string, value: RetainedKey): unknown
    delete(channelId: string): unknown
    clear?(): void
  }> = new Map<string, RetainedKey>()
) {
  return {
    key(input: Submission) {
      const signature = signatureOf(input)
      const current = retained.get(input.channelId)
      if (current?.signature === signature) return current.key
      const key = createKey()
      retained.set(input.channelId, { signature, key })
      return key
    },
    /** The key of a conversation's last send that was not acknowledged. */
    retained: (channelId: string) => retained.get(channelId)?.key,
    /** The key `input` was already sent with, so sending the same again reuses it. */
    retain(input: Submission, key: string) {
      retained.set(input.channelId, { signature: signatureOf(input), key })
    },
    /** Forgets a conversation's key, or every one; given `key`, only while it is still the retained one. */
    reset(channelId?: string, key?: string) {
      if (channelId === undefined) retained.clear?.()
      else if (key === undefined || retained.get(channelId)?.key === key) retained.delete(channelId)
    },
  }
}

/**
 * What a lead conversation's message was sent with: its picks, as `leadRequestedChoicesKey`, and how
 * it went. A run that `joined` took it answers it; one posted as its own `turn` may have it.
 */
type LeadAttempt = Readonly<{ choices: string; as?: 'joined' | 'turn' }>

const ATTEMPTS_LIMIT = 64

// They outlive a reload in this window's own storage: a person whose message reads "Not sent" may
// well reload before sending the kept draft again.
const KEPT = 'adea.unacknowledged-sends.v1'

/** Whose they are: signing out clears this device's storage, never another window's own. */
const accountNow = () => globalThis.localStorage?.getItem(ACCOUNT_STORAGE_OWNER_KEY) ?? null

function readKept(): [string, LeadAttempt][] {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEPT) ?? 'null')
    if (kept?.owner !== accountNow()) sessionStorage.removeItem(KEPT)
    else if (Array.isArray(kept?.attempts)) return kept.attempts
  } catch {
    // Without storage a reload forgets them.
  }
  return []
}

const attempts = new Map(readKept())

function writeKept() {
  try {
    sessionStorage.setItem(
      KEPT,
      JSON.stringify({
        owner: accountNow(),
        attempts: [...attempts],
      })
    )
  } catch {
    // As above.
  }
}

onAccountStorageCleared(() => {
  attempts.clear()
  writeKept()
  writeUnprepared({})
})

/**
 * Retry keys by conversation, kept with its draft, beyond any one composer: a composer goes away
 * with its thread, when another page opens or when the app closes, and sending the kept draft again
 * must still be the same message.
 */
export const submissionIdentity = createComposerSubmissionIdentity(
  createClientRequestId,
  keptSubmissionKeys
)

/**
 * Messages sent to a lead that were not acknowledged, by retry key and beyond any one view, as the
 * keys are.
 */
export const leadAttempts = {
  get: (key: string | undefined) => (key === undefined ? undefined : attempts.get(key)),
  set(key: string, attempt: LeadAttempt) {
    attempts.delete(key)
    attempts.set(key, attempt)
    if (attempts.size > ATTEMPTS_LIMIT) attempts.delete(attempts.keys().next().value!)
    writeKept()
  },
  settle(key: string) {
    if (attempts.delete(key)) writeKept()
  },
}

const UNPREPARED = 'adea.unprepared-turns.v1'
/** The window still waits for this one's answer. */
const WAITS = 'waits'
/** The page that asked went away, reloaded or closed, before the answer came. */
const LEFT = 'left'

function readUnprepared(): Record<string, string> {
  try {
    const stored = JSON.parse(sessionStorage.getItem(UNPREPARED) ?? 'null')
    return stored?.owner === accountNow() ? (stored.turns ?? {}) : {}
  } catch {
    return {}
  }
}

function writeUnprepared(turns: Record<string, string>) {
  try {
    if (Object.keys(turns).length)
      sessionStorage.setItem(UNPREPARED, JSON.stringify({ owner: accountNow(), turns }))
    else sessionStorage.removeItem(UNPREPARED)
  } catch {
    // Without storage the person prepares the turn after a reload.
  }
}

/**
 * Turns of messages sent from this window whose machine has not answered yet whether it prepared
 * them. One that a reload cut short is asked for again by this window and no other: a turn a
 * teammate or another device sent is theirs. In the window's own storage, as the keys above. A
 * duplicated tab starts with a copy of that, so only a page that went away leaves its turns behind:
 * the tab it was copied from still waits for the others.
 */
export const unpreparedTurns = {
  sent(intentId: string) {
    writeUnprepared({ ...readUnprepared(), [intentId]: WAITS })
  },
  leftBehind: (intentId: string) => readUnprepared()[intentId] === LEFT,
  settle(intentId: string) {
    const { [intentId]: found, ...others } = readUnprepared()
    if (found !== undefined) writeUnprepared(others)
  },
}

globalThis.addEventListener?.('pagehide', () => {
  const left = Object.keys(readUnprepared()).map((intentId) => [intentId, LEFT])
  if (left.length) writeUnprepared(Object.fromEntries(left))
})

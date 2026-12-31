import type { OpenedMessage } from '@adea-ai/types'

/**
 * The loaded window of one conversation: messages ascending by sequence, and
 * the cursor of the page before the oldest one, while the server says older
 * history exists.
 */
export type TranscriptHistory = Readonly<{
  messages: readonly OpenedMessage[]
  olderBefore?: number
}>

/** A backward page: ascending messages, `nextBeforeSequence` while older ones exist. */
export type TranscriptPage = Readonly<{
  messages: readonly OpenedMessage[]
  nextBeforeSequence?: number
}>

/** Older pages read on the way to one search hit, so a hit that is gone does not read everything. */
export const SEARCH_HIT_PAGES = 20

/**
 * Whether a row can keep showing its earlier copy of a message. A sealed body opens on this device
 * after the page that listed it, so the opened text counts as well as the server's version.
 */
export function sameShownMessage(previous: OpenedMessage, next: OpenedMessage): boolean {
  return (
    previous.version === next.version &&
    previous.updatedAt === next.updatedAt &&
    previous.createdAt === next.createdAt &&
    previous.bodyText === next.bodyText
  )
}

/** A sealed body this device has not opened. */
export const isUnopened = (message: OpenedMessage): boolean =>
  message.bodySealed !== undefined && message.bodyText === undefined && !message.deleted

/** Whether a page opens a body its loaded copy could not: the key that opens them has arrived. */
export function bodiesOpened(
  loaded: readonly OpenedMessage[],
  page: readonly OpenedMessage[]
): boolean {
  const unopened = new Set(loaded.filter(isUnopened).map(({ id }) => id))
  return (
    unopened.size > 0 && page.some((message) => unopened.has(message.id) && !isUnopened(message))
  )
}

/** Use the display formatter's time zone when deciding whether two instants share a day. */
export function createTranscriptDayKey(formatter: Intl.DateTimeFormat) {
  const calendar = new Intl.DateTimeFormat('en-CA-u-ca-gregory-nu-latn', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: formatter.resolvedOptions().timeZone,
  })
  return (timestamp: string) => calendar.format(new Date(timestamp))
}

/** Reuse day data while its timestamp remains in the loaded window. */
export function createTranscriptDayProjection(
  dayKey: (timestamp: string) => string,
  formatDay: (timestamp: string) => string
) {
  let previousDays = new Map<string, { key: string; label?: string }>()
  return <T extends { createdAt: string }>(messages: readonly T[], precedingTimestamp?: string) => {
    const nextDays = new Map<string, { key: string; label?: string }>()
    const dayFor = (timestamp: string) => {
      const day = nextDays.get(timestamp) ??
        previousDays.get(timestamp) ?? { key: dayKey(timestamp) }
      nextDays.set(timestamp, day)
      return day
    }
    // The first mounted row can start a new day even when the previous row is hidden.
    let previousKey = precedingTimestamp === undefined ? undefined : dayFor(precedingTimestamp).key
    const rows = messages.map((message) => {
      const timestamp = message.createdAt
      const day = dayFor(timestamp)
      const showDayDivider = previousKey !== undefined && previousKey !== day.key
      previousKey = day.key
      const dayLabel = showDayDivider ? (day.label ??= formatDay(timestamp)) : ''
      return { message, dayLabel, showDayDivider }
    })
    previousDays = nextDays
    return rows
  }
}

/** The day dividers of a transcript whose days are read, and written, by one formatter. */
export const createTranscriptDays = (formatter: Intl.DateTimeFormat) =>
  createTranscriptDayProjection(createTranscriptDayKey(formatter), (timestamp) =>
    formatter.format(new Date(timestamp))
  )

/** Merges by message id (the incoming copy wins), ascending by sequence. */
export function mergeMessages(
  current: readonly OpenedMessage[],
  incoming: readonly OpenedMessage[]
): readonly OpenedMessage[] {
  // Pages and the loaded history arrive ascending by sequence with unique ids. Merge them in one
  // pass so a tail refresh or older page does not re-key and re-sort the whole history; duplicate
  // ids keep the general path below so they collapse by id.
  const incomingById = new Map<string, OpenedMessage>()
  for (const message of incoming) {
    const { id } = message
    if (incomingById.has(id)) break
    incomingById.set(id, message)
  }
  if (incomingById.size === incoming.length) {
    const seenCurrent = new Set<string>()
    const merged: OpenedMessage[] = []
    let currentIndex = 0
    let incomingIndex = 0
    let currentMessage = current[0]
    let currentId: string | undefined = currentMessage?.id
    if (currentId !== undefined) seenCurrent.add(currentId)
    let incomingMessage = incoming[0]
    let currentSequence = currentMessage === undefined ? Infinity : currentMessage.sequence
    let incomingSequence = incomingMessage === undefined ? Infinity : incomingMessage.sequence
    let ascending = true
    while (currentMessage !== undefined || incomingMessage !== undefined) {
      let emitCurrent: OpenedMessage | undefined
      let emitIncoming: OpenedMessage | undefined
      let takeCurrent = false
      let takeIncoming = false
      if (incomingMessage === undefined) {
        takeCurrent = true
        if (!incomingById.has(currentId!)) emitCurrent = currentMessage
      } else if (currentMessage === undefined) {
        takeIncoming = true
        emitIncoming = incomingMessage
      } else if (currentSequence < incomingSequence) {
        takeCurrent = true
        if (!incomingById.has(currentId!)) emitCurrent = currentMessage
      } else if (incomingSequence < currentSequence) {
        takeIncoming = true
        emitIncoming = incomingMessage
      } else if (currentId === incomingMessage.id) {
        takeCurrent = true
        takeIncoming = true
        emitIncoming = incomingMessage
      } else {
        ascending = false
        break
      }
      if (emitCurrent !== undefined) merged.push(emitCurrent)
      if (emitIncoming !== undefined) merged.push(emitIncoming)
      if (takeCurrent) {
        currentIndex += 1
        currentMessage = current[currentIndex]
        if (currentMessage === undefined) {
          currentId = undefined
        } else {
          const sequence = currentMessage.sequence
          if (sequence <= currentSequence) {
            ascending = false
            break
          }
          currentSequence = sequence
          currentId = currentMessage.id
          if (seenCurrent.has(currentId)) {
            ascending = false
            break
          }
          seenCurrent.add(currentId)
        }
      }
      if (takeIncoming) {
        incomingIndex += 1
        incomingMessage = incoming[incomingIndex]
        if (incomingMessage !== undefined) {
          const sequence = incomingMessage.sequence
          if (sequence <= incomingSequence) {
            ascending = false
            break
          }
          incomingSequence = sequence
        }
      }
    }
    if (ascending) return merged
  }
  const merged = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) merged.set(message.id, message)
  return [...merged.values()].toSorted((left, right) => left.sequence - right.sequence)
}

/**
 * Applies the newest page. It extends the loaded window when the two meet; when
 * messages may sit between the newest loaded one and the page (more arrived than
 * one page holds while the window was away), the window restarts at the page so
 * it never shows history with a hole in it. `unlisted` names messages sent from here that no page
 * has listed yet: they stay, but say nothing about what was loaded before them.
 */
export function withTailPage(
  history: TranscriptHistory,
  page: TranscriptPage,
  unlisted: ReadonlySet<string> = new Set()
): TranscriptHistory {
  if (unlisted.size) {
    const listed = withTailPage(withoutUnlisted(history, unlisted), page)
    const sent = history.messages.filter(({ id }) => unlisted.has(id))
    return { ...listed, messages: mergeMessages(sent, listed.messages) }
  }
  const newest = history.messages.at(-1)?.sequence
  if (
    newest === undefined ||
    (page.nextBeforeSequence !== undefined && newest + 1 < page.nextBeforeSequence)
  )
    return { messages: page.messages, olderBefore: page.nextBeforeSequence }
  return {
    messages: mergeMessages(history.messages, page.messages),
    // A tail with nothing before it holds the whole conversation.
    olderBefore: page.nextBeforeSequence === undefined ? undefined : history.olderBefore,
  }
}

/** The history as pages listed it, without the messages in `unlisted`. */
export function withoutUnlisted(
  history: TranscriptHistory,
  unlisted: ReadonlySet<string>
): TranscriptHistory {
  if (!unlisted.size) return history
  return { ...history, messages: history.messages.filter(({ id }) => !unlisted.has(id)) }
}

/** Applies the page read before `history.olderBefore`. */
export function withOlderPage(history: TranscriptHistory, page: TranscriptPage): TranscriptHistory {
  return {
    messages: mergeMessages(history.messages, page.messages),
    olderBefore: page.nextBeforeSequence,
  }
}

/**
 * What a conversation's loaded history keeps once another conversation is shown: the rows that
 * were mounted (a restored reading position needs the layout it was read in) and the newest
 * `tail` messages (the refetch on return merges into them). Older pages the reader scrolled
 * through are dropped, and the cursor moves to the oldest kept message so they load again.
 */
export function retainedHistory(
  history: TranscriptHistory,
  oldestShownSequence: number | undefined,
  tail: number
): TranscriptHistory {
  const { messages } = history
  const tailStart = messages[Math.max(0, messages.length - tail)]?.sequence
  if (tailStart === undefined) return history
  const from = Math.min(oldestShownSequence ?? tailStart, tailStart)
  const index = messages.findIndex((message) => message.sequence >= from)
  if (index <= 0) return history
  const kept = messages.slice(index)
  return { messages: kept, olderBefore: kept[0]!.sequence }
}

/**
 * Drops the least recently stored entries (a Map's insertion order) until at most `entries` remain
 * and they hold at most `messages` messages between them. The entry under `keep`, the one just
 * stored, always stays.
 */
export function boundTranscriptCache<K>(
  cache: Map<K, { readonly messages: readonly unknown[] }>,
  keep: K,
  limits: Readonly<{ entries: number; messages: number }>
): void {
  let total = 0
  for (const entry of cache.values()) total += entry.messages.length
  for (const [key, entry] of cache) {
    if (cache.size <= limits.entries && total <= limits.messages) return
    if (key === keep) continue
    cache.delete(key)
    total -= entry.messages.length
  }
}

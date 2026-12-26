// Sealed names and texts as the database layer meets them: it stores them and never reads them.
import { isSealedText, parseSealedText, SEALED_TEXT_PREFIX, storableText } from '@adea-ai/types'
import { and, ilike, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

import { hashPayload } from './stable-hash'

/**
 * The identity of a request that may carry sealed texts. A retry seals the same words afresh, so a
 * seal counts only as "a sealed text of this field": the idempotency key says it is the same
 * request, and what it says stays between the person's devices.
 */
export function hashSealedPayload(value: unknown): string {
  return hashPayload(withoutSeals(value))
}

/** A request value with each seal reduced to the field it is of. */
export function withoutSeals(value: unknown): unknown {
  if (isSealedText(value)) return `${SEALED_TEXT_PREFIX}${parseSealedText(value)?.field ?? ''}`
  if (Array.isArray(value)) return value.map(withoutSeals)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        withoutSeals(entry),
      ])
    )
  return value
}

const CHANNEL_TITLE_LIMIT = 120

/** Whether a conversation may be titled so: readable, or sealed for the id its creator chose. */
export const storableChannelTitle = (title: unknown, channelId: string | undefined) =>
  storableText(title, CHANNEL_TITLE_LIMIT, { field: 'channel-title', recordId: channelId })

/** Whether a repeated request names the same title. Adea cannot compare one that is sealed. */
export const sameTitle = (stored: string, asked: string) =>
  stored === asked || (isSealedText(stored) && isSealedText(asked))

/**
 * Whether a write would put readable words over sealed ones. Only an app that cannot open them
 * sends that, and what it was editing is the placeholder.
 */
export const unseals = (stored: string | null, asked: string | undefined) =>
  asked !== undefined && isSealedText(stored) && !isSealedText(asked)

/** Matches a stored text that is readable; a sealed one is searched on the reader's own device. */
export function readableTextMatches(column: AnyPgColumn, like: string): SQL | undefined {
  return and(ilike(column, like), sql`not starts_with(${column}, ${SEALED_TEXT_PREFIX})`)
}

/**
 * Takes the place of the hash of a request that held readable words once those are sealed: with it
 * Adea could test a guess at them. A repeat of that request is then refused as a conflict.
 */
export const CLEARED_HASH = 'cleared:sealed-names'

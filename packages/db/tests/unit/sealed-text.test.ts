import { expect, test } from 'bun:test'

import { formatSealedText, type SealedTextField } from '@adea-ai/types'
import { PgDialect } from 'drizzle-orm/pg-core'

import { groupCreationPayloadHash } from '../../src/group-participation-store'
import { channels } from '../../src/schema'
import {
  hashSealedPayload,
  readableTextMatches,
  sameTitle,
  storableChannelTitle,
  unseals,
} from '../../src/sealed-text'
import { hashPayload } from '../../src/stable-hash'

const FIRST = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const seal = (field: SealedTextField, recordId: string, nonce: string) =>
  formatSealedText({
    field,
    recordId,
    ckv: 1,
    nonce: nonce.repeat(16),
    ciphertext: nonce.repeat(30),
  })

test('a retry that sealed the same words afresh is the same request', () => {
  const request = (recordId: string, nonce: string) => ({
    title: seal('task-title', recordId, nonce),
    objective: seal('task-objective', recordId, nonce),
    dependencyIds: [SECOND],
  })
  expect(hashSealedPayload(request(FIRST, 'a'))).toBe(hashSealedPayload(request(SECOND, 'b')))
  // What is readable still tells two requests apart, and so does which text is sealed.
  expect(hashSealedPayload({ ...request(FIRST, 'a'), dependencyIds: [] })).not.toBe(
    hashSealedPayload(request(FIRST, 'a'))
  )
  expect(hashSealedPayload({ title: seal('task-title', FIRST, 'a') })).not.toBe(
    hashSealedPayload({ title: 'Plan' })
  )
  expect(groupCreationPayloadHash(seal('channel-title', FIRST, 'a'), 'w', [])).toBe(
    groupCreationPayloadHash(seal('channel-title', FIRST, 'b'), 'w', [])
  )
})

test('a request with nothing sealed has the identity it always had', () => {
  const request = { title: 'Plan', objective: undefined, artifactRefs: ['a'], nested: { b: 1 } }
  expect(hashSealedPayload(request)).toBe(hashPayload(request))
})

test('a conversation’s title is readable, or sealed for the id its creator chose', () => {
  expect(storableChannelTitle('Plan', undefined)).toBe(true)
  expect(storableChannelTitle(seal('channel-title', FIRST, 'a'), FIRST)).toBe(true)
  expect(storableChannelTitle(seal('channel-title', FIRST, 'a'), undefined)).toBe(false)
  expect(storableChannelTitle(seal('channel-title', FIRST, 'a'), SECOND)).toBe(false)
  expect(sameTitle('Plan', 'Plan')).toBe(true)
  expect(sameTitle('Plan', 'Other')).toBe(false)
  expect(sameTitle(seal('channel-title', FIRST, 'a'), seal('channel-title', SECOND, 'b'))).toBe(
    true
  )
  expect(sameTitle('Plan', seal('channel-title', FIRST, 'a'))).toBe(false)
})

test('a search never matches the characters of a sealed text', () => {
  const { sql, params } = new PgDialect().sqlToQuery(readableTextMatches(channels.title, '%plan%')!)
  expect(sql).toContain('not starts_with(')
  expect(params).toEqual(['%plan%', 'adea-sealed:1:'])
})

test('an app that cannot open a sealed text never replaces it with a placeholder', () => {
  const sealed = seal('channel_title', FIRST, 'A')
  expect(unseals(sealed, 'Encrypted conversation')).toBe(true)
  expect(unseals(sealed, '')).toBe(true)
  // Sealed again, left out, or never sealed: nothing is lost.
  expect(unseals(sealed, seal('channel_title', FIRST, 'B'))).toBe(false)
  expect(unseals(sealed, undefined)).toBe(false)
  expect(unseals('Launch plan', 'New name')).toBe(false)
  expect(unseals(null, 'New name')).toBe(false)
})

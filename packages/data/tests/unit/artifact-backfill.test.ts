import { describe, expect, test } from 'bun:test'
import type { ArtifactSummary } from '@adea-ai/types'

import {
  appendArtifactPage,
  ARTIFACT_PAGE_LIMIT,
  mergeArtifactPage,
  missingArtifactIds,
} from '../../src/artifact-backfill'

/** As much of an artifact as the list reads: the id it is keyed by and the instant it is ordered by. */
const artifact = (id: string, createdAt: string): ArtifactSummary =>
  ({ id, createdAt }) as ArtifactSummary

const older = artifact('a-oldest', '2026-01-01T00:00:00.000Z')
const middle = artifact('a-middle', '2026-02-01T00:00:00.000Z')
const newest = artifact('a-newest', '2026-03-01T00:00:00.000Z')

describe('Artifact backfill', () => {
  test('caps a page and an id read at the server’s page size', () => {
    expect(ARTIFACT_PAGE_LIMIT).toBe(200)
  })

  test('names the referenced ids the list does not hold, once, in the order they are named', () => {
    const loaded = [newest, middle]
    expect(missingArtifactIds([older.id, newest.id, older.id, 'a-gone'], loaded)).toEqual([
      older.id,
      'a-gone',
    ])
  })

  test('asks for nothing when every referenced id is on the page, or nothing is referenced', () => {
    expect(missingArtifactIds([newest.id], [newest, middle])).toEqual([])
    expect(missingArtifactIds([], [newest])).toEqual([])
    expect(missingArtifactIds(['a-1'], [])).toEqual(['a-1'])
  })

  test('merges a read into the page, newest first, one row per id', () => {
    const merged = mergeArtifactPage([newest, middle], [older])
    expect(merged.map(({ id }) => id)).toEqual([newest.id, middle.id, older.id])
  })

  test('keeps the whole list in the order the paged read uses', () => {
    const merged = mergeArtifactPage([newest], [older, middle])
    expect(merged.map(({ id }) => id)).toEqual([newest.id, middle.id, older.id])
  })

  test('replaces the row a read brought again instead of listing it twice', () => {
    const renamed = { ...middle, filename: 'report-final.txt' } as ArtifactSummary
    const merged = mergeArtifactPage([newest, middle], [renamed])
    expect(merged.map(({ id }) => id)).toEqual([newest.id, middle.id])
    expect(merged[1]).toBe(renamed)
  })

  test('returns the page itself when the read changes nothing, so no reader wakes', () => {
    const loaded = [newest, middle]
    expect(mergeArtifactPage(loaded, [])).toBe(loaded)
    expect(mergeArtifactPage(loaded, [newest])).toBe(loaded)
  })

  test('breaks a shared instant by id, as the keyset cursor does', () => {
    const instant = '2026-02-01T00:00:00.000Z'
    const first = artifact('a-1', instant)
    const second = artifact('a-2', instant)
    const merged = mergeArtifactPage([second], [first])
    expect(merged.map(({ id }) => id)).toEqual(['a-2', 'a-1'])
  })
})

test('appends the older cursor page in server order, without repeating an attachment', () => {
  const loaded = [newest, older]
  const oldest = artifact('older-than-backfill', '2025-09-01T00:00:00.000Z')
  expect(appendArtifactPage(loaded, [middle, older, oldest, oldest])).toEqual([
    newest,
    older,
    middle,
    oldest,
  ])
  expect(appendArtifactPage(loaded, [older])).toBe(loaded)
})

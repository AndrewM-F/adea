import { describe, expect, test } from 'bun:test'

import { devOperationDefinitions } from '../../../packages/types/src/dev-runtime'

import {
  archiveShelfReady,
  archiveShelfError,
  archiveTimeLabel,
  archiveShelfUnavailable,
  beginArchiveShelfLoad,
  cancelPendingDelete,
  confirmPendingDelete,
  requestDelete,
  restoreCompleted,
  SESSION_DELETE_OPERATION,
  sessionDeleteContractAvailable,
  type ArchiveShelfState,
} from '../src/sidebar/archive-shelf-model'

const items = [
  { id: 's1', projectId: 'p1', title: 'Old session', archivedAt: '2026-09-01T00:00:00.000Z' },
  { id: 's2', projectId: 'p2', title: 'Older session', archivedAt: '2026-08-01T00:00:00.000Z' },
]

const ready: ArchiveShelfState = archiveShelfReady(items)

describe('archive shelf model', () => {
  test('loading and unavailable states never fabricate items', () => {
    expect(beginArchiveShelfLoad()).toEqual({ status: 'loading', items: [] })
    expect(archiveShelfUnavailable('unavailable')).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      items: [],
    })
  })

  test('provider errors preserve recoverable sessions and name the failure', () => {
    expect(archiveShelfError('connection lost', ready)).toEqual({
      ...ready,
      status: 'error',
      reason: 'connection lost',
    })
  })

  test('archive timestamps are readable and missing timestamps never imply recency', () => {
    const timestamp = items[0]!.archivedAt
    expect(archiveTimeLabel(timestamp)).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(timestamp)
      )
    )
    for (const value of ['recently', '', '2026-99-01T00:00:00Z']) {
      expect(archiveTimeLabel(value)).toBe('Archive time unavailable')
    }
  })

  test('archive times follow a time zone change on the next task (adea#368)', async () => {
    const timestamp = '2026-01-01T00:00:00Z'
    const inZone = (timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone,
      }).format(new Date(timestamp))
    await Promise.resolve()
    const original = Intl.DateTimeFormat.prototype.resolvedOptions
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
      return { ...original.call(this), timeZone: 'Pacific/Auckland' }
    }
    try {
      // Rows formatted in one pass share the zone read at its start (the matchers are kept out of
      // the pass because they can run queued tasks).
      const first = archiveTimeLabel(timestamp)
      Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
        return { ...original.call(this), timeZone: 'America/Los_Angeles' }
      }
      const sameTask = archiveTimeLabel(timestamp)
      // A zone change reaches the page between tasks, so the next task reads the zone again.
      await Promise.resolve()
      const nextTask = archiveTimeLabel(timestamp)
      expect([first, sameTask, nextTask]).toEqual([
        inZone('Pacific/Auckland'),
        inZone('Pacific/Auckland'),
        inZone('America/Los_Angeles'),
      ])
    } finally {
      Intl.DateTimeFormat.prototype.resolvedOptions = original
      await Promise.resolve()
    }
  })

  test('restore removes exactly the restored session', () => {
    expect(restoreCompleted(ready, 's1').items.map((item) => item.id)).toEqual(['s2'])
    expect(restoreCompleted(ready, 'ghost')).toBe(ready)
  })

  test('a destructive delete requires an explicit confirmation step', () => {
    const requested = requestDelete(ready, 's1')
    expect(requested.pendingDeleteId).toBe('s1')
    // Cancel returns to the ready state with no pending deletion.
    expect(cancelPendingDelete(requested)).toEqual(ready)
    // Confirm commits the pending id exactly once and clears it.
    const commit = confirmPendingDelete(requested)
    expect(commit).toEqual({ state: { ...ready, pendingDeleteId: undefined }, commitId: 's1' })
    expect(confirmPendingDelete(ready).commitId).toBeUndefined()
  })

  test('the registry carries the session delete host contract', () => {
    expect(sessionDeleteContractAvailable(devOperationDefinitions)).toBe(true)
    expect(SESSION_DELETE_OPERATION).toBe('dev.session.delete')
  })
})

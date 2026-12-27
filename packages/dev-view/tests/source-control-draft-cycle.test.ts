import { expect, test } from 'bun:test'
import {
  createAppStorage,
  type KeyValueStorage,
  type ReviewDraft,
} from '../src/source-control-app/model/persistence'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const oldHead = 'a'.repeat(40)
const newHead = 'b'.repeat(40)
const draft: ReviewDraft = { headSha: oldHead, verdict: 'comment', body: 'original', comments: [] }
function memory() {
  const data = new Map<string, string>()
  const storage: KeyValueStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
  return { data, storage, open: () => createAppStorage(storage, scope) }
}

test('editing a stale review preserves its original head and comments while viewed marks reset', () => {
  const { open } = memory()
  const first = open()
  first.saveViewed('pr', oldHead, new Set(['例.ts']))
  first.saveDraft('pr', draft)
  const second = open()
  const comments = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    line: i + 2,
    startLine: i + 1,
    path: '例.ts',
    side: 'right' as const,
    body: '🪶'.repeat(128),
  }))
  second.saveDraft('pr', { ...draft, comments })
  const body = 'é'.repeat(32000)
  first.saveDraft('pr', { ...first.loadDraft('pr')!, body })
  const restored = open()
  expect(restored.loadViewed('pr', newHead).size).toBe(0)
  expect(restored.loadDraft('pr')).toEqual({ ...draft, body, comments })
  restored.saveDraft('pr', { ...draft, body: '', comments })
  expect(open().loadDraft('pr')?.comments).toEqual(comments)
  restored.saveDraft('pr', { ...draft, body: '' })
  expect(open().loadDraft('pr')).toBeUndefined()
})

test('a failed backup still returns readable comments and preserves the original until a retry', () => {
  const { data, storage, open } = memory()
  const app = open()
  app.saveDraft('pr', draft)
  const key = [...data.keys()][0]!
  const valid = { id: 'a', path: 'file.ts', line: 5, side: 'left', body: 'valid' }
  const damaged = JSON.stringify({ ...draft, comments: [null, valid] })
  data.set(key, damaged)
  const write = storage.setItem
  storage.setItem = () => {
    throw new Error('full')
  }
  expect(app.loadDraft('pr')).toEqual({ ...draft, comments: [valid] })
  expect(data.get(key)).toBe(damaged)
  storage.setItem = write
  const recovered = app.loadDraft('pr')!
  app.saveDraft('pr', { ...recovered, body: 'edited' })
  expect(data.get(key + ':quarantine:v1')).toBe(damaged)
  expect(open().loadDraft('pr')).toEqual({ ...draft, body: 'edited', comments: [valid] })
})

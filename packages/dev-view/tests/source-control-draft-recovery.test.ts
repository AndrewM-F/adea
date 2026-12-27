import { expect, test } from 'bun:test'
import { flush } from 'solid-js'
import {
  createAppStorage,
  decodeDraft,
  type KeyValueStorage,
} from '../src/source-control-app/model/persistence'
import { createUnsentText } from '../src/source-control-app/model/unsent'
import {
  REVIEW_DRAFT_TTL_MS,
  REVIEW_NOTES_MAX,
  REVIEW_NOTE_BODY_MAX,
  changeReviewNotes,
  loadReviewNotes,
  saveReviewNotes,
  type ReviewNote,
} from '../src/source-control/review-notes-model'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const now = new Date('2026-12-15T10:00:00Z')
const key = 'review'
const draft = { headSha: 'a'.repeat(40), body: 'draft', comments: [], verdict: 'comment' as const }
const note = (id: string, age = 0): ReviewNote => {
  const at = new Date(now.getTime() - age).toISOString()
  return {
    id,
    createdAt: at,
    updatedAt: at,
    revision: 1,
    body: 'note ' + id,
    anchor: { mode: 'staged', path: 'src/例.ts', excerpt: [] },
  }
}

function memory() {
  const data = new Map<string, string>()
  const store: KeyValueStorage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v)
    },
    removeItem: (k) => {
      data.delete(k)
    },
  }
  return { data, store }
}

test('a refused deletion masks an older stored draft until another save succeeds', () => {
  const { store } = memory()
  const app = createAppStorage(store, scope)
  app.saveDraft(key, draft)
  const remove = store.removeItem
  store.removeItem = () => {
    throw new Error('blocked')
  }
  app.saveDraft(key, undefined)
  expect(app.loadDraft(key)).toBeUndefined()
  expect(createAppStorage(store, scope).loadDraft(key)).toEqual(draft)
  store.removeItem = remove
  const newer = { ...draft, body: 'updated' }
  app.saveDraft(key, newer)
  expect(app.loadDraft(key)).toEqual(newer)
  expect(createAppStorage(store, scope).loadDraft(key)).toEqual(newer)
})

test('damaged inline comments do not displace intact comments or change their order', () => {
  const first = { id: 'left', path: '例.ts', body: 'before', line: 9, startLine: 1, side: 'left' }
  const last = { ...first, id: 'right', side: 'right', body: 'after' }
  const comments = [
    first,
    null,
    { ...first, line: 1.5 },
    { ...first, line: Number.MAX_SAFE_INTEGER + 1 },
    { ...first, side: 'both' },
    { ...first, path: 'x'.repeat(1025) },
    { ...first, body: 42 },
    last,
  ]
  expect(decodeDraft({ ...draft, comments, verdict: 'unexpected' })).toEqual({
    ...draft,
    comments: [first, last],
  })
})

const field = (side: string) =>
  createUnsentText('review\ngh:demo/sample#12\nsrc/例.ts\n' + side + ':9')

test('a rebuilt inline field retains whitespace and Unicode independently on each diff side', () => {
  const left = field('left')
  const right = field('right')
  try {
    left.set('  é\n🪶  ')
    right.set('other')
    flush()
    expect(field('left').text()).toBe('  é\n🪶  ')
    expect(right.text()).toBe('other')
    left.set('')
    flush()
    expect(left.text()).toBe('')
    expect(field('left').text()).toBe('')
    expect(field('right').text()).toBe('other')
  } finally {
    left.set('')
    right.set('')
    flush()
  }
})

test('an expired duplicate cannot hide a valid copy at the retention boundary', () => {
  const { store, data } = memory()
  const boundary = note('a', REVIEW_DRAFT_TTL_MS)
  const notes = [note('a', REVIEW_DRAFT_TTL_MS + 1), boundary, note('a'), note('b')]
  data.set(key, JSON.stringify({ version: 1, notes }))
  expect(loadReviewNotes(store, key, now)).toEqual([boundary, note('b')])
})

test('a pane reads fresh notes until a write fails, then retries from its held edits', () => {
  const { store } = memory()
  const first = note('first'),
    other = note('other'),
    local = note('local')
  expect(saveReviewNotes(store, key, [first, other])).toBe(true)
  const write = store.setItem
  store.setItem = () => {
    throw new Error('quota')
  }
  const pending = changeReviewNotes(
    store,
    key,
    { shown: [first], unsaved: false },
    now,
    (notes) => [...notes, local]
  )
  expect(pending).toEqual({ shown: [first, other, local], unsaved: true })
  expect(loadReviewNotes(store, key, now)).toEqual([first, other])
  store.setItem = write
  const retried = changeReviewNotes(store, key, pending, now, (notes) =>
    notes.filter((entry) => entry.id !== 'first')
  )
  expect(retried).toEqual({ shown: [other, local], unsaved: false })
  expect(loadReviewNotes(store, key, now)).toEqual(retried.shown)
})

test('an overfull review preserves the original bytes before replacement and refuses an oversized write', () => {
  const { store, data } = memory()
  const notes = Array.from({ length: REVIEW_NOTES_MAX + 1 }, (_, i) => note(String(i)))
  const original = JSON.stringify({ version: 1, notes }, null, 1)
  data.set(key, original)
  expect(loadReviewNotes(store, key, now)).toEqual(notes.slice(0, REVIEW_NOTES_MAX))
  const saved = note('replacement')
  expect(saveReviewNotes(store, key, [saved])).toBe(true)
  expect(data.get(key + ':quarantine:v1')).toBe(original)
  const large = notes.slice(0, REVIEW_NOTES_MAX).map((entry) => ({
    ...entry,
    body: 'x'.repeat(REVIEW_NOTE_BODY_MAX),
    anchor: { ...entry.anchor, path: 'a'.repeat(2048) },
  }))
  expect(saveReviewNotes(store, key, large)).toBe(false)
  expect(loadReviewNotes(store, key, now)).toEqual([saved])
})

test('a refused backup leaves the damaged review intact instead of overwriting it', () => {
  const { store, data } = memory()
  const valid = note('keep')
  const raw = JSON.stringify({
    version: 1,
    notes: [valid, { ...note('bad'), anchor: { ...valid.anchor, excerpt: Array(9).fill('line') } }],
  })
  data.set(key, raw)
  const set = store.setItem
  store.setItem = (k, v) => {
    if (k !== key) throw new Error('quota')
    set(k, v)
  }
  expect(loadReviewNotes(store, key, now)).toEqual([valid])
  expect(saveReviewNotes(store, key, [note('new')])).toBe(false)
  expect(data.get(key)).toBe(raw)
})

test('a transient read error leaves edits visible for a retry', () => {
  const { store } = memory()
  const prior = note('prior'),
    local = note('local')
  const get = store.getItem
  store.getItem = () => {
    throw new Error('unavailable')
  }
  const pending = changeReviewNotes(
    store,
    key,
    { shown: [prior], unsaved: false },
    now,
    (notes) => [...notes, local]
  )
  expect(pending).toEqual({ shown: [prior, local], unsaved: true })
  store.getItem = get
  const saved = changeReviewNotes(store, key, pending, now, (notes) => notes)
  expect(saved.unsaved).toBe(false)
  expect(loadReviewNotes(store, key, now)).toEqual([prior, local])
})

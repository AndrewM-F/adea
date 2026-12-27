import { expect, test } from 'bun:test'
import { createAppStorage } from '../src/source-control-app/model/persistence'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const comment = { id: '1', line: 2, side: 'left', body: 'keep', path: '例.ts' }
const draft = { headSha: 'a'.repeat(40), verdict: 'comment', body: 'first', comments: [comment] }

test('backup preserves exactly the damaged text decoded before another pane saved', () => {
  const damaged = JSON.stringify({ ...draft, comments: [comment, null] }, null, 2)
  const newer = JSON.stringify({ ...draft, body: 'next' })
  let current = damaged
  const backups: string[] = []
  const app = createAppStorage(
    {
      getItem: () => {
        const snapshot = current
        current = newer
        return snapshot
      },
      setItem: (key, raw) => {
        expect(key.endsWith(':quarantine:v1')).toBe(true)
        backups.push(raw)
      },
      removeItem: () => {},
    },
    scope
  )
  expect(app.loadDraft('pr')).toEqual(draft)
  expect(backups).toEqual([damaged])
  expect(app.loadDraft('pr')).toEqual({ ...draft, body: 'next' })
  expect(backups).toEqual([damaged])
})

test('a failed read does not quarantine healthy text from a later successful read', () => {
  let failed = false
  const writes: string[] = []
  const app = createAppStorage(
    {
      getItem: () => {
        if (!failed) {
          failed = true
          throw new Error('temporarily unavailable')
        }
        return JSON.stringify(draft)
      },
      setItem: (_, raw) => {
        writes.push(raw)
      },
      removeItem: () => {},
    },
    scope
  )
  expect(app.loadDraft('pr')).toBeUndefined()
  expect(app.loadDraft('pr')).toEqual(draft)
  expect(writes).toEqual([])
})

// The remote page's kept draft (adea#432) while its read is still on the way: what a person types
// meanwhile and what they left last time both stay.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const kept = new Map<string, string>()
let read = Promise.withResolvers<void>()
const actual = { ...(await import('../src/lib/offline/current')) }
mock.module('../src/lib/offline/current', () => ({
  ...actual,
  offlineStore: () => ({
    // Reads in order, as the browser's database does: a later save never shows in an earlier read.
    readDraft: async (key: string) => {
      const text = kept.get(key)
      await read.promise
      return text
    },
    saveDraft: async (key: string, text: string) => {
      if (text) kept.set(key, text)
      else kept.delete(key)
    },
  }),
}))
const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { workspaceStore } = await import('@adea-ai/state')
const { useKeptDraft } = await import('../src/components/remote/offline/unsent-messages')

// A conversation of its own for each test: a workspace keeps its drafts.
let channelId = 'c'
const keyOf = () => `w/${channelId}`
const draft = () => workspaceStore.getState().drafts[channelId]
const type = (text: string) => {
  workspaceStore.getState().setDraft(channelId, text)
  flush()
}
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
let dispose: (() => void) | undefined
const open = async () => {
  dispose = render(() => {
    useKeptDraft({ workspaceId: 'w', channelId })
    return null
  }, document.body)
  await wait()
}
const leave = () => {
  dispose?.()
  dispose = undefined
}

beforeEach(() => {
  channelId += 'c'
  kept.clear()
  read = Promise.withResolvers<void>()
  workspaceStore.getState().switchWorkspace('w')
})
afterEach(leave)
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a kept draft comes back', async () => {
  kept.set(keyOf(), 'Left last time')
  await open()
  read.resolve()
  await wait()
  expect(draft()).toBe('Left last time')
})

test('typing before the kept draft was read keeps both', async () => {
  kept.set(keyOf(), 'Left last time')
  await open()
  type('New words')
  read.resolve()
  await wait()
  expect(draft()).toBe('Left last time\n\nNew words')
  await wait(600)
  expect(kept.get(keyOf())).toBe('Left last time\n\nNew words')
})

test('leaving before the kept draft was read keeps both', async () => {
  kept.set(keyOf(), 'Left last time')
  await open()
  type('New words')
  leave()
  read.resolve()
  await wait()
  expect(kept.get(keyOf())).toBe('Left last time\n\nNew words')
})

test('text sent before the kept draft was read does not come back', async () => {
  await open()
  type('Sent already')
  type('')
  read.resolve()
  await wait(600)
  expect(draft()).toBe('')
  expect(kept.get(keyOf())).toBeUndefined()
})

test('a draft still open in this window wins over its kept copy', async () => {
  kept.set(keyOf(), 'Older copy')
  type('Newer text')
  await open()
  read.resolve()
  await wait()
  expect(draft()).toBe('Newer text')
})

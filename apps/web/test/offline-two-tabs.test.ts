import { expect, test } from 'bun:test'
import { IDBFactory } from 'fake-indexeddb'

import { openDatabase } from '../src/lib/offline/database'
import { OFFLINE_DATABASE, OFFLINE_STORES } from '../src/lib/offline/names'
import { createOfflineStore } from '../src/lib/offline/store'

const path = (name: string) => `/api/v1/workspaces/${name}/channels`

/** One browser whose tabs share what is kept. */
async function browser() {
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, new IDBFactory())
  // Each look at the clock is a moment later, so no two answers are kept at the same one.
  let at = Date.now()
  const tab = async () => {
    const store = createOfflineStore({ database, now: () => (at += 1) })
    await store.confirm('person-a')
    return store
  }
  const kept = async (names: readonly string[]) => {
    const store = await tab()
    const read = await Promise.all(names.map((name) => store.readAnswer(path(name))))
    return read.map((answer) => answer?.body)
  }
  return { kept, tab }
}

test('two tabs keep each other’s answers', async () => {
  const { kept, tab } = await browser()
  const [first, second] = [await tab(), await tab()]
  await first.saveAnswer(path('a'), 'a')
  await second.saveAnswer(path('b'), 'b')
  await first.saveAnswer(path('c'), 'c')
  // The next page to open drops what the index does not name.
  expect(await kept(['a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
})

test('two tabs that save at the same moment keep both answers', async () => {
  const { kept, tab } = await browser()
  const tabs = [await tab(), await tab()]
  const names = Array.from({ length: 10 }, (_, index) => `w${index}`)
  await Promise.all(names.map((name, index) => tabs[index % 2]!.saveAnswer(path(name), name)))
  expect(await kept(names)).toEqual(names)
})

test('an answer one tab drops is not named again by the other', async () => {
  const { kept, tab } = await browser()
  const [first, second] = [await tab(), await tab()]
  await first.saveAnswer(path('a'), 'a')
  await second.saveAnswer(path('b'), 'b')
  await first.dropAnswers((name) => name === path('b'))
  await second.saveAnswer(path('c'), 'c')
  expect(await kept(['a', 'b', 'c'])).toEqual(['a', undefined, 'c'])
})

test('an answer that turns back to what a tab kept first replaces the other tab’s', async () => {
  const { kept, tab } = await browser()
  const [first, second] = [await tab(), await tab()]
  await first.saveAnswer(path('a'), 'before')
  await second.saveAnswer(path('a'), 'between')
  await first.saveAnswer(path('a'), 'before')
  expect(await kept(['a'])).toEqual(['before'])
})

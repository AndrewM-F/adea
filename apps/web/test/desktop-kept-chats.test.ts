import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { toast } from '@adea-ai/ui/components/ui/toast'

import {
  showDamagedSettings,
  showKeptChats,
  showSpendCapStandIn,
} from '../src/lib/desktop-kept-chats'

const shown: Array<Parameters<typeof toast.show>[0]> = []
const show = spyOn(toast, 'show').mockImplementation((options) => shown.push(options))
beforeEach(() => void (shown.length = 0))
afterAll(() => show.mockRestore())

test('a replaced chats file is named in a toast that stays', async () => {
  await showKeptChats(async () => '/data/conversations.sqlite.corrupt-1')
  expect(shown).toHaveLength(1)
  expect(shown[0]).toMatchObject({ persistent: true })
  expect(shown[0]!.description).toContain('/data/conversations.sqlite.corrupt-1')
})

test('chats brought back from a copy are said, with where the damaged file is', async () => {
  await showKeptChats(async () => ({
    kept: '/data/conversations.sqlite.corrupt-1',
    copyFrom: '2026-12-24T10:00:00.000Z',
  }))
  expect(shown).toHaveLength(1)
  expect(shown[0]).toMatchObject({ persistent: true })
  expect(shown[0]!.description).toContain('Anything newer is missing')
  expect(shown[0]!.description).toContain('/data/conversations.sqlite.corrupt-1')
})

test('nothing is said when no file was replaced or the shell cannot answer', async () => {
  await showKeptChats(async () => null)
  await showKeptChats(() => Promise.reject(new Error('unknown command')))
  expect(shown).toHaveLength(0)
})

test('unreadable spend caps are said, with the cap that applies', async () => {
  await showSpendCapStandIn(async () => 'last')
  await showSpendCapStandIn(async () => 'default')
  await showSpendCapStandIn(async () => null)
  await showSpendCapStandIn(() => Promise.reject(new Error('unknown command')))
  expect(shown.map(({ description }) => description)).toEqual([
    'The last caps you set still apply. Pick a cap in Settings › Octy to save it again.',
    'No cap applies until you pick one in Settings › Octy.',
  ])
})

test('damaged settings are said, with the files that hold them', async () => {
  await showDamagedSettings(async () => ['/data/device-sync.json'])
  await showDamagedSettings(async () => [])
  await showDamagedSettings(() => Promise.reject(new Error('unknown command')))
  expect(shown.map(({ description }) => description)).toEqual([
    'They are back to their defaults. The damaged file is /data/device-sync.json',
  ])
})

import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { toast } from '@adea-ai/ui/components/ui/toast'

import { showKeptChats } from '../src/lib/desktop-kept-chats'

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

test('nothing is said when no file was replaced or the shell cannot answer', async () => {
  await showKeptChats(async () => null)
  await showKeptChats(() => Promise.reject(new Error('unknown command')))
  expect(shown).toHaveLength(0)
})

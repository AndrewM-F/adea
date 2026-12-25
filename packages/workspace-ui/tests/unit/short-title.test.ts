import { expect, test } from 'bun:test'

import { CONVERSATION_TITLE_LIMIT, shortTitle } from '../../src/new-conversation-model'

test('a title at the limit is kept, and one over it is cut on a word', () => {
  const exact = 'x'.repeat(CONVERSATION_TITLE_LIMIT)
  expect(shortTitle(exact)).toBe(exact)
  expect(shortTitle(`${exact}y`)).toBe(`${'x'.repeat(CONVERSATION_TITLE_LIMIT - 1)}…`)
  expect(shortTitle('one two three four', 12)).toBe('one two…')
})

test('a cut never leaves half an emoji or half a combined character', () => {
  expect(shortTitle(`${'x'.repeat(10)}🚀 launch`, 12)).toBe(`${'x'.repeat(10)}…`)
  // A family emoji is several code points joined into one character.
  expect(shortTitle(`${'x'.repeat(8)}👩‍👩‍👧 trip`, 12)).toBe(`${'x'.repeat(8)}…`)
})

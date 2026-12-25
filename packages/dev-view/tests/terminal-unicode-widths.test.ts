// Emoji take two cells in the grid, as programs and Herdr Core count them.
import { expect, test } from 'bun:test'
import { Terminal } from '@xterm/xterm'
import { useWideEmoji } from '../src/terminal/unicode-widths'

async function written(text: string) {
  const terminal = new Terminal({ allowProposedApi: true })
  useWideEmoji(terminal)
  await new Promise<void>((done) => terminal.write(text, done))
  return terminal.buffer.active
}

// The widths Herdr Core reports for the same text (`CSI 6 n` after each).
test.each([
  ['a', 1],
  ['é', 1],
  ['e\u0301', 1],
  ['日', 2],
  ['한', 2],
  ['ｱ', 1],
  ['→❯…█⏺', 5],
  ['☀', 1],
  ['☀\uFE0F', 1],
  ['✅', 2],
  ['⭐', 2],
  ['🎉', 2],
  ['🫠', 2],
  ['👍🏽', 4],
  ['👨‍👩‍👧', 6],
  ['🇫🇷', 4],
  ['1\uFE0F\u20E3', 1],
  ['𛀁', 2],
] as const)('%s takes %d cells', async (text, cells) => {
  expect((await written(text)).cursorX).toBe(cells)
})

test('what follows an emoji keeps its column', async () => {
  // Two rows of a table, as an agent draws one.
  const buffer = await written('│ ✅ ok │\r\n│ no    │')
  for (const row of [0, 1]) expect(buffer.getLine(row)!.getCell(8)!.getChars()).toBe('│')
})

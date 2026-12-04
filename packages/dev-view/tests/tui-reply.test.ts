// Chat UI for any agent CLI (Andrew, Dec 4): a CLI with no structured driver is driven through its
// terminal, and its reply is read off its screen. These pin what counts as the reply.
import { expect, test } from 'bun:test'

import {
  cleanTuiReply,
  tuiInputBytes,
  tuiReply,
  tuiReplyLines,
  tuiScreenWorking,
} from '../src/chat/model/tui-reply'
import { readTuiScreen, registerTuiBridge, tuiBridge } from '../src/terminal/tui-bridge'

const screen = (lines: string[], top = 0, alternate = false) => ({ lines, top, alternate })

test('a line-mode CLI: the reply is what it wrote after the message, minus the echo', () => {
  const before = screen(['$ aider', 'Aider v0.80', '> '], 0)
  const after = screen(
    ['$ aider', 'Aider v0.80', '> fix the typo in README', 'Fixed "teh" to "the".', '', '> '],
    0
  )
  expect(tuiReply(before, after, 'fix the typo in README')).toBe('Fixed "teh" to "the".')
})

/** A full-screen TUI's input box and footer, whose token count changes as it works. */
const chrome = (tokens: number) => [
  '╭──────────────────────────╮',
  '│ >                        │',
  '╰──────────────────────────╯',
  `  ${tokens} tokens · ? for shortcuts`,
]

test('a full-screen TUI: its input box and footer drop out, even when a number in them changed', () => {
  const before = screen([' ✻ Welcome to the CLI', '', ...chrome(0)], 0, true)
  const after = screen(
    [
      ' ✻ Welcome to the CLI',
      '',
      '> what is 2+2?',
      '',
      '● 2 + 2 = 4.',
      '',
      '  It is the same as 2 × 2.',
      '',
      ...chrome(1234),
    ],
    0,
    true
  )
  expect(tuiReply(before, after, 'what is 2+2?')).toBe('2 + 2 = 4.\n\nIt is the same as 2 × 2.')
})

test('only the screen at send time counts as seen; older scrollback can repeat in the reply', () => {
  const before = screen(['old: Done', '> '], 1)
  const after = screen(['old: Done', '> again', 'Done', '> '], 1)
  expect(tuiReplyLines(before, after, 'again')).toEqual(['Done'])
})

test('the working hint is the CLI saying it is busy, and never part of the reply', () => {
  const before = screen(['> '], 0)
  const working = screen(
    ['> go', '● Reading files', '✻ Thinking… (3s · esc to interrupt)', '> '],
    0
  )
  expect(tuiScreenWorking(before, working)).toBe(true)
  expect(tuiReply(before, working, 'go')).toBe('Reading files')
  const done = screen(['> go', '● Reading files', '● All good.', '> '], 0)
  expect(tuiScreenWorking(before, done)).toBe(false)
})

test('cleaning drops box sides, rules and shared indent, and keeps code indent within it', () => {
  expect(
    cleanTuiReply(['  ──────', '  result', '    def f():', '      return 1', '', '', '', '  end'])
  ).toBe('result\n  def f():\n    return 1\n\nend')
  expect(cleanTuiReply(['╭────╮', '│ ok │', '╰────╯'])).toBe('ok')
})

test('a message goes in as one paste where the CLI asked for that, and Enter after it', () => {
  expect(tuiInputBytes('one\ntwo', true)).toEqual({
    body: '\x1b[200~one\ntwo\x1b[201~',
    submit: '\r',
  })
  // Without bracketed paste a newline would submit early: the lines go in as one.
  expect(tuiInputBytes('one\ntwo', false)).toEqual({ body: 'one two', submit: '\r' })
})

test('the screen is read as logical lines, with the screen top found among them', () => {
  const rows = [
    { text: 'scrollback', wrapped: false },
    { text: 'a long line that wr', wrapped: false },
    { text: 'apped', wrapped: true },
    { text: 'last  ', wrapped: false },
  ]
  const read = readTuiScreen({
    buffer: {
      active: {
        type: 'normal',
        baseY: 1,
        length: rows.length,
        getLine: (y) =>
          rows[y]
            ? {
                isWrapped: rows[y]!.wrapped,
                translateToString: (trim) => (trim ? rows[y]!.text.trimEnd() : rows[y]!.text),
              }
            : undefined,
      },
    },
  })
  expect(read).toEqual({
    lines: ['scrollback', 'a long line that wrapped', 'last'],
    top: 1,
    alternate: false,
  })
})

test('a terminal offers its bridge while its pane is mounted', () => {
  const bridge = {
    write: () => true,
    bracketedPaste: () => false,
    screen: () => screen([]),
    onChange: () => () => {},
  }
  const unregister = registerTuiBridge('terminal-x', bridge)
  expect(tuiBridge('terminal-x')).toBe(bridge)
  unregister()
  expect(tuiBridge('terminal-x')).toBeUndefined()
  expect(tuiBridge(undefined)).toBeUndefined()
})

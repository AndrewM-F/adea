// Chat UI for any agent CLI (Andrew, Dec 4): a CLI with no structured driver is driven through its
// terminal, and its reply is read off its screen. These pin what counts as the reply.
import { expect, test } from 'bun:test'

import {
  cleanTuiReply,
  pasteText,
  tuiInputBytes,
  tuiReply,
  tuiReplyLines,
  tuiScreenText,
  tuiScreenWorking,
  tuiShowsTyped,
} from '../src/chat/model/tui-reply'
import { registerTuiBridge, tuiBridge } from '../src/terminal/tui-bridge'
import { readTuiScreen } from '../src/terminal/tui-screen'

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

test('a message keeps its line breaks and tabs, and no other control character', () => {
  const text = 'a\x03b\x1b[201~c\r\nd\te\x9bf\x7f'
  expect(tuiInputBytes(text, true).body).toBe('\x1b[200~ab[201~c\nd\tef\x1b[201~')
  expect(tuiInputBytes(text, false).body).toBe('ab[201~c d ef')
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
    muted: [false, false, false],
  })
})

/** A buffer cell and row as xterm hands them out, `dim` for every non-blank cell. */
const cell = (chars: string, dim: boolean) => ({
  getChars: () => chars,
  isDim: () => (dim ? 1 : 0),
  isItalic: () => 0,
})
const row = (text: string, dim: boolean) => ({
  isWrapped: false,
  length: text.length,
  translateToString: () => text,
  getCell: (x: number) => cell(text[x] ?? '', dim && text[x] !== ' '),
})

test('a line drawn all dim or italic is muted, and a muted line is never reply text', () => {
  const rows = [row('> go', false), row('Thinking about it', true), row('Done.', false)]
  const read = readTuiScreen({
    buffer: {
      active: { type: 'normal', baseY: 0, length: rows.length, getLine: (y) => rows[y] },
    },
  })
  expect(read.muted).toEqual([false, true, false])
  expect(tuiReply(screen(['> '], 0), read, 'go')).toBe('Done.')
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

// Read off real CLIs on Linux (Dec 4: OpenCode 2.4, Codex 0.174, Pi 1.8): their status lines,
// footers and collapsed thinking are chrome, not the reply.
test('OpenCode: the session view, build line, collapsed thoughts and status line drop out', () => {
  const before = screen(['  ┃  Ask anything… "Fix a TODO in the codebase"', '  ╹▀▀▀▀▀▀▀▀'], 0, true)
  const after = screen(
    [
      '  New session                                               +',
      '  ┃ What is 2+2? Answer in one short sentence.',
      '  + 1 thought',
      '  2+2 equals 4.',
      '  Build · MiMo-V2.6-Flash · 1.9s · 62.2 tok/s',
      '  ╹▀▀▀▀▀▀▀▀',
      '  /tmp/work:master                    13.0K (1%)  ctrl+p commands',
    ],
    0,
    true
  )
  expect(tuiReply(before, after, 'What is 2+2? Answer in one short sentence.')).toBe(
    '2+2 equals 4.'
  )
})

test('Codex: its reply mark goes, the list keeps its bullets, timing and status lines drop', () => {
  const before = screen(['› Ask Codex to do anything', '  ← for agents · ? for shortcuts'], 0, true)
  const after = screen(
    [
      '› List three primary colors as a markdown bullet list, nothing else.',
      '• • Red',
      '  • Yellow',
      '  • Blue',
      '▸ Worked for 1s • 5:09 PM',
      '› Ask Codex to do anything',
      '  GPT-6.1 Terra high · /tmp/work · List primary colors',
    ],
    0,
    true
  )
  expect(
    tuiReply(before, after, 'List three primary colors as a markdown bullet list, nothing else.')
  ).toBe('- Red\n- Yellow\n- Blue')
})

test('a welcome panel that loses its box keeps counting as seen', () => {
  const before = screen(
    ['╭──────────────────────╮', '│ permissions: YOLO mode │', '╰──────────────────────╯'],
    0,
    true
  )
  const after = screen(['permissions: YOLO mode', '', '• 2 + 2 = 4.'], 0, true)
  expect(tuiReply(before, after, 'What is 2+2?')).toBe('2 + 2 = 4.')
})

test("Codex: a usage tip under the reply drops out, a tip in the reply's own words stays", () => {
  const before = screen(['› Ask Codex to do anything'], 0, true)
  const after = screen(
    [
      '› Create a file named hello.txt containing the word hi.',
      '• Created hello.txt containing hi.',
      '  └ Tip: Use ^x p to open presets.',
      '› Ask Codex to do anything',
    ],
    0,
    true
  )
  expect(tuiReply(before, after, 'Create a file named hello.txt containing the word hi.')).toBe(
    'Created hello.txt containing hi.'
  )
  expect(cleanTuiReply(['Tip: keep commits small.'])).toBe('Tip: keep commits small.')
})

test('Pi: the token and cost footer drops out', () => {
  const before = screen(['', '↑0 ↓0 $0.000 0.0%/1.0M (auto)   mimo-v2.6-flash • high'], 0, true)
  const after = screen(
    [
      'What is 2+2?',
      'Result: 2 + 2 = 4.',
      '',
      '↑32k ↓18 R512 CH1.6% $0.004 3.1%/1.0M (auto)   mimo-v2.6-flash • high',
    ],
    0,
    true
  )
  expect(tuiReply(before, after, 'What is 2+2?')).toBe('Result: 2 + 2 = 4.')
})

test('a typed message shows once a line holds its start, or the CLI folded it as a paste', () => {
  const before = screen(['Welcome', '> '], 0)
  expect(tuiShowsTyped(before, screen(['Welcome', '> '], 0), 'hello there')).toBe(false)
  expect(tuiShowsTyped(before, screen(['Welcome', '> hello there'], 0), 'hello there')).toBe(true)
  expect(
    tuiShowsTyped(before, screen(['Welcome', '> [Pasted text #1 +40 lines]'], 0), 'a\nb')
  ).toBe(true)
  // The control characters left out of the typed text are not looked for either.
  const typed = screen(['Welcome', '> [31mred text'], 0)
  expect(tuiShowsTyped(before, typed, '\x1b[31mred\x07 text')).toBe(true)
  expect(tuiShowsTyped(before, screen(['Welcome', '> one'], 0), 'one\rtwo')).toBe(true)
})

test("a CLI's own question shows as its screen does: marker, options and key hints kept", () => {
  const asking = screen(
    [
      '╭──────────────────────────────────────╮',
      '│ Trust this folder?                   │',
      '│ /tmp/work                            │',
      '│ > 1. Trust and continue              │',
      '│   2. Back                            │',
      '╰──────────────────────────────────────╯',
      '  enter continue · esc back · ^c quit',
    ],
    0,
    true
  )
  expect(tuiScreenText(asking)).toBe(
    '```text\nTrust this folder?\n/tmp/work\n> 1. Trust and continue\n  2. Back\n  enter continue · esc back · ^c quit\n```'
  )
})

test('text for a terminal keeps line breaks and tabs only, and is one line where a paste is not one block', () => {
  const text = 'a\x03b\x1b[201~c\r\nd\te\x9bf\x7f\n'
  expect(pasteText(text)).toBe('ab[201~c\nd\tef\n')
  expect(pasteText(text, false)).toBe('ab[201~c d ef ')
})

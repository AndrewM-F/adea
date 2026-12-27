import { describe, expect, test } from 'bun:test'

import { ansiLineText, parseAnsi } from '@adea-ai/ui/components/composites/terminal'

import { redactDisplay } from '../src/chat/presentation'
import {
  followRedaction,
  parseTerminalOutput,
  stripTerminalControls,
  terminalSgrText,
  type ChatTerminalSpan,
} from '../src/chat/model/terminal-style'

const ESC = '\u001b'

/** Each styled run as its text and style, so a case reads as what a person sees. */
function styled(text: string, spans: readonly ChatTerminalSpan[]) {
  return spans.map((span) => [text.slice(span.start, span.end), span.style])
}

function display(raw: string) {
  const parsed = parseTerminalOutput(raw)
  const shown = redactDisplay(parsed.text, 16_384, { layout: true, trace: true })
  return styled(shown.text, followRedaction(parsed.spans, shown.sources!))
}

function parse(raw: string) {
  const { text, spans } = parseTerminalOutput(raw)
  return { text, runs: styled(text, spans) }
}

describe('SGR styles', () => {
  test.each([
    ['1', { bold: true }],
    ['2', { dim: true }],
    ['3', { italic: true }],
    ['4', { underline: true }],
    ['31', { fg: 1 }],
    ['37', { fg: 7 }],
    ['42', { bg: 2 }],
    ['91', { fg: 9 }],
    ['97', { fg: 15 }],
    ['104', { bg: 12 }],
    ['38;5;208', { fg: 208 }],
    ['48;5;3', { bg: 3 }],
    ['38;2;255;128;0', { fg: '#ff8000' }],
    ['48;2;0;0;16', { bg: '#000010' }],
    ['38:5:208', { fg: 208 }],
    ['48:5:3', { bg: 3 }],
    ['38:2::255:128:0', { fg: '#ff8000' }],
    ['38:2:255:128:0', { fg: '#ff8000' }],
    ['1;48:2:0:0:16', { bold: true, bg: '#000010' }],
    ['4:3', { underline: true }],
  ])('ESC[%sm', (parameters, style) => {
    expect(parse(`${ESC}[${parameters}mhi`)).toEqual({ text: 'hi', runs: [['hi', style]] })
  })

  test('reset, an empty list and the per-attribute resets end what they name', () => {
    expect(
      parse(
        `${ESC}[1;31ma${ESC}[0mb${ESC}[4mc${ESC}[mD${ESC}[1;2;3;4;32;41me${ESC}[22mf${ESC}[23;24mg${ESC}[39;49mh`
      ).runs
    ).toEqual([
      ['a', { bold: true, fg: 1 }],
      ['c', { underline: true }],
      ['e', { bold: true, dim: true, italic: true, underline: true, fg: 2, bg: 1 }],
      ['f', { italic: true, underline: true, fg: 2, bg: 1 }],
      ['g', { fg: 2, bg: 1 }],
    ])
  })

  test('nested codes add to the style in force, and equal neighbours are one run', () => {
    expect(
      parse(`${ESC}[1mbold ${ESC}[34mblue${ESC}[39m again${ESC}[1m still${ESC}[0m`).runs
    ).toEqual([
      ['bold ', { bold: true }],
      ['blue', { bold: true, fg: 4 }],
      [' again still', { bold: true }],
    ])
  })

  test('codes that are read but not drawn change nothing around them', () => {
    expect(parse(`${ESC}[5;7;9;31mx`).runs).toEqual([['x', { fg: 1 }]])
  })

  test('colon parameters: 4:0 ends underline, others are read and not drawn, a bad one drops the list', () => {
    expect(parse(`${ESC}[4mu${ESC}[4:0mv${ESC}[58:5:1;31mw${ESC}[38:5:999;32my`).runs).toEqual([
      ['u', { underline: true }],
      ['wy', { fg: 1 }],
    ])
  })
})

describe('malformed and overlong SGR is removed and changes nothing', () => {
  test.each([
    ['an extended colour cut short', `${ESC}[38;5mx`],
    ['a 256-colour index out of range', `${ESC}[38;5;256mx`],
    ['a truecolor channel out of range', `${ESC}[38;2;1;2;300mx`],
    ['a truecolor colour missing a channel', `${ESC}[38;2;1;2mx`],
    ['a number too long to be one', `${ESC}[0031mx`],
    ['an overlong list', `${ESC}[${'1;'.repeat(40)}31mx`],
    ['a colon colour index out of range', `${ESC}[38:5:256mx`],
    ['a private marker', `${ESC}[?31mx`],
  ])('%s', (_, raw) => {
    expect(parse(raw)).toEqual({ text: 'x', runs: [] })
  })

  test('a malformed list keeps the style already in force', () => {
    expect(parse(`${ESC}[32ma${ESC}[38;5;999mb`).runs).toEqual([['ab', { fg: 2 }]])
  })
})

describe('every other control sequence is stripped exactly as before', () => {
  const samples = [
    `${ESC}]0;title${ESC}\\after`,
    `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`,
    `${ESC}]0;bell title\u0007after`,
    `a${ESC}[2Kb${ESC}[3;4Hc${ESC}[?25ld${ESC}Me${ESC}7f`,
    `${ESC}[31mred${ESC}[0m plain ${ESC}]unterminated`,
    `stray ${ESC}[\nnext`,
    `${ESC}[38;5;208mwarning${ESC}[39m see ${ESC}]8;;https://example.com${ESC}\\the docs${ESC}]8;;${ESC}\\`,
  ]
  test.each(samples)('%j', (raw) => {
    expect(parseTerminalOutput(raw).text).toBe(stripTerminalControls(raw))
  })

  test('a non-SGR sequence leaves the style in force untouched', () => {
    expect(parse(`${ESC}[31ma${ESC}[2Kb${ESC}]0;t${ESC}\\c`).runs).toEqual([['abc', { fg: 1 }]])
  })
})

describe('a sequence split between chunks', () => {
  test('one the output ends inside is held back, and the next chunk completes it', () => {
    const whole = `ok ${ESC}[1;31merror${ESC}[0m`
    for (let cut = 0; cut <= whole.length; cut += 1) {
      const first = parse(whole.slice(0, cut))
      expect(first.text).not.toContain('[')
      expect(first.text).not.toContain(ESC)
      expect('ok error'.startsWith(first.text)).toBe(true)
    }
    expect(parse(`ok ${ESC}[1;3`)).toEqual({ text: 'ok ', runs: [] })
    expect(parse(`ok ${ESC}`)).toEqual({ text: 'ok ', runs: [] })
    expect(parse(whole).runs).toEqual([['error', { bold: true, fg: 1 }]])
  })

  test('only a bounded tail is held back: a stray ESC[ before a long run is shown as before', () => {
    const raw = `a${ESC}[${'1'.repeat(100)}`
    expect(parseTerminalOutput(raw).text).toBe(stripTerminalControls(raw))
  })
})

describe('styles follow the redacted text', () => {
  test('a replacement takes the style where its match began, and later runs keep their place', () => {
    expect(
      display(`${ESC}[31mkey sk-abcdefgh12345678${ESC}[0m then ${ESC}[32mok${ESC}[0m\n`)
    ).toEqual([
      ['key [secret redacted]', { fg: 1 }],
      ['ok', { fg: 2 }],
    ])
  })

  test('a secret split by a colour code is still redacted', () => {
    const parsed = parseTerminalOutput(`token sk-abcd${ESC}[1mefgh12345678${ESC}[0m done`)
    const shown = redactDisplay(parsed.text, 16_384, { layout: true, trace: true })
    expect(shown.text).toBe('token [secret redacted] done')
    expect(styled(shown.text, followRedaction(parsed.spans, shown.sources!))).toEqual([])
  })

  test('removed control bytes and astral characters keep the offsets aligned', () => {
    expect(display(`a\u0007${ESC}[33m😀b${ESC}[0m c /home/someone/x ${ESC}[4md`)).toEqual([
      ['😀b', { fg: 3 }],
      ['d', { underline: true }],
    ])
  })

  test('a cut at the display bound cuts the runs with it', () => {
    const parsed = parseTerminalOutput(`${ESC}[31m${'r'.repeat(10)}`)
    const shown = redactDisplay(parsed.text, 4, { layout: true, trace: true })
    expect(followRedaction(parsed.spans, shown.sources!)).toEqual([
      { start: 0, end: 4, style: { fg: 1 } },
    ])
  })

  test('tracing does not change what redaction shows', () => {
    const value = `Bearer abc.def /Users/me/x -----BEGIN KEY-----\nzz\n-----END KEY----- secret_123456789`
    const plain = redactDisplay(value, 16_384, { layout: true })
    const traced = redactDisplay(value, 16_384, { layout: true, trace: true })
    expect(traced.text).toBe(plain.text)
    expect(traced.sources).toHaveLength(traced.text.length)
  })
})

describe('the styles written back for the shared terminal', () => {
  const raw = `$ ${ESC}[1;31merror${ESC}[0m in ${ESC}[4;38;5;208mfile${ESC}[0m\n${ESC}[48;2;0;128;255;3mx${ESC}[m tail`

  test('carry only the validated SGR, and the shared parser reads back the same text', () => {
    const { text, spans } = parseTerminalOutput(raw)
    const written = terminalSgrText(text, spans)
    expect(written).toBe(
      `$ ${ESC}[0;1;31merror${ESC}[0m in ${ESC}[0;4;38;5;208mfile${ESC}[0m\n${ESC}[0;3;48;2;0;128;255mx${ESC}[0m tail`
    )
    expect(parseAnsi(written).map(ansiLineText).join('\n')).toBe(text)
  })

  test('the shared parser draws each style the parser read', () => {
    const { text, spans } = parseTerminalOutput(`${ESC}[1;2;3;4;91;104mall${ESC}[0m`)
    const [line] = parseAnsi(terminalSgrText(text, spans))
    expect(line?.segments).toEqual([
      {
        text: 'all',
        style: { bold: true, dim: true, italic: true, underline: true, fg: 9, bg: 12 },
      },
    ])
  })

  test('plain text is written unchanged, and growing output keeps its prefix', () => {
    expect(terminalSgrText('no colour', [])).toBe('no colour')
    const before = parseTerminalOutput(`a ${ESC}[32mgre`)
    const after = parseTerminalOutput(`a ${ESC}[32mgreen`)
    expect(
      terminalSgrText(after.text, after.spans).startsWith(
        terminalSgrText(before.text, before.spans)
      )
    ).toBe(true)
  })

  test('foreground and background RGB keep leading zeroes and high bytes in channel order', () => {
    const style = { fg: '#0080ff', bg: '#ff0100' }
    expect(terminalSgrText('x', [{ start: 0, end: 1, style }])).toBe(
      `${ESC}[0;38;2;0;128;255;48;2;255;1;0mx`
    )
  })

  test('repeated colours survive gaps, adjacent styles and a long palette', () => {
    const colours = Array.from({ length: 64 }, (_, index) => index + 16)
    const palette = [...colours, ...colours.toReversed()]
    const runs = palette.map((colour) => `${ESC}[38;5;${colour}m✓${ESC}[m `).join('')
    const { text, spans } = parseTerminalOutput(runs + `${ESC}[32m🙂${ESC}[31mx${ESC}[32m🙂`)
    const expected = palette.map((colour) => `${ESC}[0;38;5;${colour}m✓${ESC}[0m `).join('')
    const written = terminalSgrText(text, spans)
    expect(written).toBe(expected + `${ESC}[0;32m🙂${ESC}[0;31mx${ESC}[0;32m🙂`)
    expect(parseAnsi(written).map(ansiLineText).join('\n')).toBe(text)
  })

  test('a style that is not one the parser writes is left out', () => {
    expect(terminalSgrText('ab', [{ start: 0, end: 2, style: { fg: 300, bg: 'red;5' } }])).toBe(
      `${ESC}[0mab`
    )
  })
})

import { describe, expect, test } from 'bun:test'

import { createPeerOutputFilter } from '../src/lib/peer-terminal-filter'

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)
/** Runs the text through a filter in the given cuts and shows NULs as `.`. */
function filtered(...parts: string[]): string {
  const filter = createPeerOutputFilter()
  const out: number[] = []
  for (const part of parts) out.push(...filter.push(bytes(part)))
  out.push(...filter.flush())
  return new TextDecoder().decode(Uint8Array.from(out)).replaceAll('\0', '.')
}
const blank = (text: string) => '.'.repeat(bytes(text).byteLength)

describe('peer terminal output filter (round-2 N6)', () => {
  test('blanks OSC 52 clipboard writes, BEL or ST terminated, keeping the length', () => {
    const write = '\x1b]52;c;ZXZpbA==\x07'
    expect(filtered(`a${write}b`)).toBe(`a${blank(write)}b`)
    const st = '\x1b]52;c;ZXZpbA==\x1b\\'
    expect(filtered(`a${st}b`)).toBe(`a${blank(st)}b`)
    // The 8-bit forms, as UTF-8: OSC (U+009D) and ST (U+009C).
    const c1 = '\u009d52;c;ZXZpbA==\u009c'
    expect(filtered(`a${c1}b`)).toBe(`a${blank(c1)}b`)
  })

  test('blanks hyperlinks, cwd, notifications and unknown OSCs, and DCS, APC, PM and SOS', () => {
    for (const sequence of [
      '\x1b]8;;https://evil.example\x07',
      '\x1b]7;file:///etc\x07',
      '\x1b]9;hello\x07',
      '\x1b]777;notify;a;b\x07',
      '\x1b]1337;File=x\x07',
      '\x1b]x\x07',
      '\x1b_Gf=1;AAAA\x1b\\',
      '\x1b^private\x1b\\',
      '\x1bXstring\x1b\\',
      '\u0090payload\u009c',
      '\u009fapc\u009c',
    ])
      expect(filtered(`<${sequence}>`)).toBe(`<${blank(sequence)}>`)
    // tmux passthrough: the doubled ESC ends the DCS where an emulator would, so the OSC 52 inside
    // is read and dropped too; only the bare string terminator after it is left.
    const tmux = '\x1bPtmux;\x1b\x1b]52;c;eA==\x07'
    expect(filtered(`<${tmux}\x1b\\>`)).toBe(`<${blank(tmux)}\x1b\\>`)
  })

  test('keeps titles, colors and prompt marks, and every other escape sequence', () => {
    for (const sequence of [
      '\x1b]0;my title\x07',
      '\x1b]2;title\x1b\\',
      '\x1b]4;1;rgb:ff/00/00\x07',
      '\x1b]11;?\x07',
      '\x1b]104\x07',
      '\x1b]133;A\x07',
      '\x1b[31mred\x1b[0m',
      '\x1b[2J\x1b[H',
      '\x1b7\x1b8',
      'é ü  ',
    ])
      expect(filtered(sequence)).toBe(sequence)
  })

  test('decides a sequence cut across reads, whatever the cut', () => {
    const text = `ok\x1b]52;c;ZXZpbA==\x07\x1b]2;t\x07\u009d52;x\u009cend`
    const expected = `ok${blank('\x1b]52;c;ZXZpbA==\x07')}\x1b]2;t\x07${blank('\u009d52;x\u009c')}end`
    const raw = bytes(text)
    for (let cut = 0; cut <= raw.byteLength; cut += 1) {
      const filter = createPeerOutputFilter()
      const out = [
        ...filter.push(raw.slice(0, cut)),
        ...filter.push(raw.slice(cut)),
        ...filter.flush(),
      ]
      expect(out).toHaveLength(raw.byteLength)
      expect(new TextDecoder().decode(Uint8Array.from(out)).replaceAll('\0', '.')).toBe(expected)
    }
    // Byte by byte too.
    const filter = createPeerOutputFilter()
    const out: number[] = []
    for (const byte of raw) out.push(...filter.push(Uint8Array.of(byte)))
    out.push(...filter.flush())
    expect(new TextDecoder().decode(Uint8Array.from(out)).replaceAll('\0', '.')).toBe(expected)
  })

  test('a kept OSC cannot hide a dropped one, and an unterminated one stays dropped', () => {
    const inner = '\x1b]52;c;eA==\x07'
    expect(filtered(`\x1b]0;title${inner}`)).toBe(`\x1b]0;title${blank(inner)}`)
    // A drop runs until its terminator, across reads; the stream's end blanks what is held.
    expect(filtered('\x1b]52;c;', 'ZXZp', 'bA==')).toBe(blank('\x1b]52;c;ZXZpbA=='))
    expect(filtered('a\x1b]5')).toBe(`a${blank('\x1b]5')}`)
  })
})

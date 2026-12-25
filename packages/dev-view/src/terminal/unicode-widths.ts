import type { IUnicodeVersionProvider, Terminal } from '@xterm/xterm'

/** Wide characters newer than xterm's Unicode 6 table that are no emoji: CJK and kana additions. */
const WIDE_RANGES = [
  [0xa960, 0xa97c],
  [0x16fe0, 0x18d08],
  [0x1aff0, 0x1b2fb],
  [0x1f200, 0x1f265],
] as const
const FIRST_EMOJI = 0x231a
const EMOJI = /^\p{Emoji_Presentation}$/u

const isWide = (codepoint: number): boolean =>
  codepoint >= FIRST_EMOJI &&
  (WIDE_RANGES.some(([first, last]) => codepoint >= first && codepoint <= last) ||
    EMOJI.test(String.fromCodePoint(codepoint)))

/** xterm's own packing of a character that is two cells wide and joins nothing. */
const TWO_CELLS = 2 << 1

/**
 * Gives emoji the two cells that programs and Herdr Core give them. xterm knows the widths of
 * Unicode 6 only and drew most emoji in one cell: the next character went on top of it, and the
 * rest of a table's or an agent's line was off by one. The public API has no way to reach the
 * table it extends, so without it the widths stay as they were.
 */
export function useWideEmoji(terminal: Terminal): void {
  const inner = terminal as unknown as {
    _core?: { unicodeService?: { _activeProvider?: IUnicodeVersionProvider } }
  }
  // oxlint-disable-next-line no-underscore-dangle
  const base = inner._core?.unicodeService?._activeProvider
  if (!base) return
  terminal.unicode.register({
    version: 'adea',
    wcwidth: (codepoint) => (isWide(codepoint) ? 2 : base.wcwidth(codepoint)),
    charProperties: (codepoint, preceding) =>
      isWide(codepoint) ? TWO_CELLS : base.charProperties(codepoint, preceding),
  })
  terminal.unicode.activeVersion = 'adea'
}

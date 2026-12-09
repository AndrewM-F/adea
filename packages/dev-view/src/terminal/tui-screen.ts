/*
 * The terminal's screen as Chat UI reads it (tui-reply): logical lines, where the screen top is
 * among them, and which lines the program drew muted. Pure, so a headless xterm reads it the same.
 */

/** The terminal's text, one entry per logical line (rows a long line wrapped onto are joined). */
export type TuiScreen = Readonly<{
  lines: readonly string[]
  /** The index in `lines` of the first line on screen; scrollback sits above it. */
  top: number
  /** The program drew on the alternate screen (a full-screen TUI): there is no scrollback. */
  alternate: boolean
  /**
   * Per line, whether all its text is dim or italic. CLIs draw thinking, timings and hints that
   * way, and none of it is reply text.
   */
  muted?: readonly boolean[]
}>

type TuiBufferCell = Readonly<{
  getChars(): string
  isDim(): number
  isItalic(): number
}>

/** The part of xterm's buffer API the screen read uses. */
export type TuiBufferSource = Readonly<{
  buffer: {
    readonly active: {
      readonly type: 'normal' | 'alternate'
      readonly baseY: number
      readonly length: number
      getLine(y: number):
        | {
            readonly isWrapped: boolean
            readonly length?: number
            translateToString(trimRight?: boolean): string
            getCell?(x: number): TuiBufferCell | undefined
          }
        | undefined
    }
  }
}>

type SourceLine = NonNullable<ReturnType<TuiBufferSource['buffer']['active']['getLine']>>

/** A row whose text is only whitespace, which `rowMuted` answers without reading cells. */
const BLANK_ROW = /^\s*$/

/** Whether every non-blank cell of a row is dim or italic; undefined for a blank row. */
function rowMuted(line: SourceLine, text: string): boolean | undefined {
  if (!line.getCell || line.length === undefined) return false
  // A row with no visible text is the common case in a 1,000-line scrollback and
  // answering it from the row's text costs one scan instead of a cell lookup,
  // string and trim per column.
  if (BLANK_ROW.test(text)) return undefined
  let any = false
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)
    if (!cell) break
    const chars = cell.getChars()
    if (chars === '' || chars.trim() === '') continue
    // Most rows end here, on their first character.
    if (!cell.isDim() && !cell.isItalic()) return false
    any = true
  }
  return any ? true : undefined
}

/** Reads the active buffer as logical lines, so a reply does not break where the screen wrapped. */
export function readTuiScreen(source: TuiBufferSource): TuiScreen {
  const buffer = source.buffer.active
  const lines: string[] = []
  // undefined while a line has no text yet: muted only when it has text and all of it is muted.
  const muted: (boolean | undefined)[] = []
  let top = 0
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    // Untrimmed, so a space at the wrap point survives the join; each line is trimmed once joined.
    const text = line.translateToString(false)
    const joins = line.isWrapped && lines.length > 0
    const rowIsMuted = rowMuted(line, text)
    if (y === buffer.baseY) top = joins ? lines.length - 1 : lines.length
    if (joins) {
      lines[lines.length - 1] += text
      const previous = muted[muted.length - 1]
      muted[muted.length - 1] =
        previous === false || rowIsMuted === false ? false : (previous ?? rowIsMuted)
    } else {
      lines.push(text)
      muted.push(rowIsMuted)
    }
  }
  return {
    lines: lines.map((line) => line.trimEnd()),
    top,
    alternate: buffer.type === 'alternate',
    muted: muted.map((value) => value === true),
  }
}

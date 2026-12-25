/*
 * Chat UI over an agent CLI that has no structured driver reads the CLI's reply off its screen.
 * Nothing here knows any one CLI: the reply to a message is the text that appeared on screen after
 * it was sent and was not on screen before. The CLI's own chrome (its input box, status footer,
 * banner) was on screen before the message too, so it drops out, as does the echo of the message.
 * A line whose only change is a number (a token count, a timer) counts as the line it was.
 */
import type { TuiScreen } from '../../terminal/tui-screen'

/** Box borders and rules a TUI draws around its input and panels: not reply text. */
const DRAWING_ONLY = /^[\s─━│┃┄┅┆┇┈┉┊┋╌╍╎╏═║╭╮╯╰┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬╴╵╶╷╸╹╺╻▔▁▏▕▀▄█▌▐▖▗▘▝░▒▓-]*$/
/** A working line's hint (Claude Code, Codex, Gemini CLI and others say this while they run). */
const INTERRUPT_HINT = /\b(esc|ctrl\+c|ctrl-c|\^c) to (interrupt|cancel|stop)\b/i
/** Marks a TUI puts before a reply's paragraphs and tool results, at any indent. */
const LEAD_MARK = /^(\s*)(?:[●⏺◆◇▶⎿└]\s)/
/** Marks that are also list bullets: a lead mark only at the line's start, a bullet when indented. */
const EDGE_MARK = /^()(?:[•▸›»]\s)/
/** A list bullet a TUI drew as a glyph: chat writes it as Markdown. */
const GLYPH_BULLET = /^(\s*)[•◦▪‣]\s/
/**
 * A CLI's status and footer lines: timings, token counts and costs, key hints. Two ` · `
 * separators, a token rate, ↑/↓ token counts with a cost or share, a clock time after a
 * separator, or a key hint in a column layout.
 */
const STATUS_LINE = [
  /\s[·•]\s.*\s[·•]\s/,
  /\d\s?tok\/s\b/i,
  /[↑↓]\s?\d.*(?:\$\d|%)/,
  /\s[·•]\s+\d{1,2}:\d{2}(?:\s?[AP]M)?\s*$/i,
  /\?\s+for shortcuts/i,
]
const KEY_HINT = /\b(?:ctrl|shift|alt|cmd|meta|opt)\+[\w-]+\s+[a-z]/i
/** A collapsed summary of thinking or tool calls, such as `+ 1 edit, 2 thoughts`. */
const COLLAPSED = /^\s*\+\s?\d+\s+[a-z]+(?:,\s*\d+\s+[a-z]+)*\s*$/i
/** A header with a button drawn far to its right, such as `New session          +`. */
const HEADER_BUTTON = /\S\s{8,}[+×✕⋯…]\s*$/
/** A CLI's usage tip naming a key or a slash command, such as Codex's `└ Tip: Use ^x p …`. */
const USAGE_TIP =
  /^\s*(?:[└⎿]\s*)?(?:pro\s)?tip:\s.*(?:\^[a-z]|\b(?:ctrl|shift|alt|cmd|meta)\+|\s\/[a-z])/i
/** Box sides around a line's text. */
const BOX_SIDES = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/

/** Whether `line` is the CLI's chrome rather than reply text. */
function chromeLine(line: string): boolean {
  if (STATUS_LINE.some((pattern) => pattern.test(line))) return true
  if (KEY_HINT.test(line) && /\S\s{3,}\S/.test(line)) return true
  return COLLAPSED.test(line) || HEADER_BUTTON.test(line) || USAGE_TIP.test(line)
}

/**
 * Two screen lines count as one line when they differ only in numbers, spacing and the box sides
 * around them (a welcome panel that collapses keeps its lines, minus the box).
 */
function lineKey(line: string): string {
  return line
    .replace(/^[\s│┃║]+|[\s│┃║]+$/g, '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The lines a screen showed, by key and count. */
function countLines(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(lineKey(line), (counts.get(lineKey(line)) ?? 0) + 1)
  return counts
}

/** The lines to read the reply from: from the screen's top at send on (scrollback included). */
function replyRegion(before: TuiScreen, after: TuiScreen): readonly string[] {
  // A full-screen TUI redraws its one screen; a line-mode CLI writes below what was there.
  const start =
    after.alternate || before.alternate ? after.top : Math.min(before.top, after.lines.length)
  // Muted lines (thinking, timings, hints) are never the reply.
  return after.lines.slice(start).filter((_, index) => !after.muted?.[start + index])
}

/**
 * The raw lines of the reply to `sent`: what is on screen now from where the screen stood at send,
 * minus every line that was on screen then, minus the echo of the message.
 */
export function tuiReplyLines(before: TuiScreen, after: TuiScreen, sent: string): string[] {
  const seen = countLines(before.lines.slice(before.top))
  const echo = sent
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim()
  let echoed = false
  const lines: string[] = []
  for (const line of replyRegion(before, after)) {
    const key = lineKey(line)
    const count = seen.get(key) ?? 0
    if (count > 0 && key !== '') {
      seen.set(key, count - 1)
      continue
    }
    if (!echoed && echo && line.includes(echo) && line.trim().length <= echo.length + 8) {
      echoed = true
      continue
    }
    lines.push(line)
  }
  return lines
}

/** Turns the reply's screen lines into chat text: no chrome, no marks, no shared indent. */
export function cleanTuiReply(lines: readonly string[]): string {
  const kept: string[] = []
  for (const raw of lines) {
    if (INTERRUPT_HINT.test(raw)) continue
    const boxed = BOX_SIDES.exec(raw)
    const line = boxed ? boxed[1]! : raw
    if (line.trim() !== '' && DRAWING_ONLY.test(line)) continue
    if (chromeLine(line)) continue
    // The mark gives way to spaces, so the paragraph lines up with the lines it wrapped onto.
    const unmarked = [LEAD_MARK, EDGE_MARK].reduce(
      (text, mark) =>
        text.replace(
          mark,
          (found, indent: string) => indent + ' '.repeat(found.length - indent.length)
        ),
      line
    )
    kept.push(unmarked.replace(GLYPH_BULLET, '$1- '))
  }
  const indents = kept
    .filter((line) => line.trim() !== '')
    .map((line) => /^\s*/.exec(line)![0].length)
  const shared = indents.length > 0 ? Math.min(...indents) : 0
  const text = kept
    .map((line) => line.slice(shared).trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/** Whether the CLI still says it is working: its interrupt hint is on screen below the message. */
export function tuiScreenWorking(before: TuiScreen, after: TuiScreen): boolean {
  return replyRegion(before, after).some((line) => INTERRUPT_HINT.test(line))
}

/**
 * Whether the screen shows what was just typed: a line holding the start of `typed` that was not
 * on screen before, or a new line where the CLI folded a paste (`[Pasted text #1]`). A CLI that
 * is still starting can drop typed input, and then nothing shows.
 */
export function tuiShowsTyped(before: TuiScreen, after: TuiScreen, typed: string): boolean {
  // What was typed is the cleaned text, not the message as written.
  const first = pasteText(typed)
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim()
  if (!first) return true
  const probe = lineKey(first.slice(0, 24))
  const shown = (line: string) => lineKey(line).includes(probe) || /\bpaste/i.test(line)
  // From the screen top at send: a line-mode CLI's older scrollback is not this message.
  const count = (screen: TuiScreen) =>
    screen.lines.slice(screen.alternate ? 0 : before.top).filter(shown).length
  return count(after) > count(before)
}

/**
 * The CLI's screen as it stands, for a question it asks of its own (a menu, a trust prompt): only
 * borders go, so its selection marker, its options and its key hints stay, muted or not. As a
 * fenced block, so `> 1. …` reads as the screen shows it.
 */
export function tuiScreenText(screen: TuiScreen): string {
  const start = screen.alternate ? 0 : screen.top
  const lines = screen.lines
    .slice(start)
    .map((raw) => BOX_SIDES.exec(raw)?.[1] ?? raw)
    .filter((line) => line.trim() === '' || !DRAWING_ONLY.test(line))
  const indents = lines
    .filter((line) => line.trim() !== '')
    .map((line) => /^\s*/.exec(line)![0].length)
  const shared = indents.length > 0 ? Math.min(...indents) : 0
  const text = lines
    .map((line) => line.slice(shared).trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text === '' ? '' : '```text\n' + text.replaceAll('```', "'''") + '\n```'
}

/**
 * The bottom of the CLI's screen (its last `rows` lines with text), where a full-screen CLI asks
 * its own questions: a permission menu sits right above its input box.
 */
export function tuiScreenTail(screen: TuiScreen, rows = 16): string {
  const start = screen.alternate ? 0 : screen.top
  const lines = screen.lines.slice(start)
  let end = lines.length
  while (end > 0 && lines[end - 1]!.trim() === '') end -= 1
  return tuiScreenText({
    ...screen,
    alternate: true,
    lines: lines.slice(Math.max(0, end - rows), end),
  })
}

/** The reply to `sent` as chat shows it. */
export function tuiReply(before: TuiScreen, after: TuiScreen, sent: string): string {
  return cleanTuiReply(tuiReplyLines(before, after, sent))
}

/**
 * `text` as one bracketed paste for a CLI. Control characters are keys to it, and an escape could
 * end the paste early, so only line breaks and tabs are kept.
 */
export function cliPaste(text: string): string {
  return `\x1b[200~${pasteText(text)}\x1b[201~`
}

/**
 * `text` for a terminal, with only its line breaks and tabs kept of all control characters. Where a
 * paste is not one block (`block` false) a line break would be Enter, so the lines go in as one.
 */
export function pasteText(text: string, block = true): string {
  const kept = text.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '')
  return block ? kept : kept.replace(/[\n\t]/g, ' ')
}

/** The bytes that type `text` into a CLI and submit it. */
export function tuiInputBytes(
  text: string,
  bracketedPaste: boolean
): Readonly<{ body: string; submit: string }> {
  // A CLI that asked for bracketed paste takes a many-line message as one block.
  const body = bracketedPaste ? cliPaste(text) : pasteText(text, false)
  return { body, submit: '\r' }
}

/** Keys a TUI's menus and prompts take, as chat offers them. */
export const TUI_KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  enter: '\r',
  escape: '\x1b',
} as const
export type TuiKey = keyof typeof TUI_KEYS

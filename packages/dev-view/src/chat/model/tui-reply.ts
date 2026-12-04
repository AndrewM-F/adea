/*
 * Chat UI over an agent CLI that has no structured driver reads the CLI's reply off its screen.
 * Nothing here knows any one CLI: the reply to a message is the text that appeared on screen after
 * it was sent and was not on screen before. The CLI's own chrome (its input box, status footer,
 * banner) was on screen before the message too, so it drops out, as does the echo of the message.
 * A line whose only change is a number (a token count, a timer) counts as the line it was.
 */
import type { TuiScreen } from '../../terminal/tui-bridge'

/** Box borders and rules a TUI draws around its input and panels: not reply text. */
const DRAWING_ONLY = /^[\s─━│┃┄┅┆┇┈┉┊┋╌╍╎╏═║╭╮╯╰┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬▔▁▏▕-]*$/
/** A working line's hint (Claude Code, Codex, Gemini CLI and others say this while they run). */
const INTERRUPT_HINT = /\b(esc|ctrl\+c|ctrl-c|\^c) to (interrupt|cancel|stop)\b/i
/** Marks a TUI puts before a reply's paragraphs and tool results. */
const LEAD_MARK = /^(\s*)(?:[●⏺•◆◇▶▸›»⎿└]\s)/
/** Box sides around a line's text. */
const BOX_SIDES = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/

/** Two screen lines count as one line when they differ only in numbers and spacing. */
function lineKey(line: string): string {
  return line.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()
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
  if (after.alternate || before.alternate) return after.lines.slice(after.top)
  return after.lines.slice(Math.min(before.top, after.lines.length))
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
    // The mark gives way to spaces, so the paragraph lines up with the lines it wrapped onto.
    kept.push(
      line.replace(
        LEAD_MARK,
        (mark, indent: string) => indent + ' '.repeat(mark.length - indent.length)
      )
    )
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

/** The reply to `sent` as chat shows it. */
export function tuiReply(before: TuiScreen, after: TuiScreen, sent: string): string {
  return cleanTuiReply(tuiReplyLines(before, after, sent))
}

/** The bytes that type `text` into a CLI and submit it. */
export function tuiInputBytes(
  text: string,
  bracketedPaste: boolean
): Readonly<{ body: string; submit: string }> {
  // A CLI that asked for bracketed paste takes a many-line message as one block; one without it
  // would read each newline as Enter, so its lines go in as one line.
  const body = bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text.replace(/\r?\n/g, ' ')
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

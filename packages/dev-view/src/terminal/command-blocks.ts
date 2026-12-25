// Command blocks inside the terminal grid (Adea view).
//
// Clean-room: built on xterm's public marker and decoration APIs and on the
// verified events the host re-emits as OSC 6974 (see the desktop shell's
// shell-integration.ts). No donor terminal's block code, names or strings.
//
// The host strips every 6974 a program prints and only re-emits events whose
// key and counter it verified, so a 6974 reaching this renderer is the shell
// wrapper's own report. Markers pin each event to the buffer line the cursor
// was on when it arrived, which is exactly where the block begins and ends.
import type { IDecoration, IMarker, Terminal } from '@xterm/xterm'

import { isPromptContextField, type PromptContext, type PromptContextField } from './prompt-context'

export type ShellEvent =
  /** `inserts`: the shell takes a whole command between two INSERT_KEY sequences. */
  | { kind: 'S'; shell: string; promptMode: string; inserts?: true }
  | { kind: 'A' }
  | { kind: 'C'; command: string }
  | { kind: 'D'; exitCode: number }
  | { kind: 'P'; cwd: string }
  | { kind: 'G'; branch: string }
  | { kind: 'N'; version: string }
  /** Prompt context for the toolbar chips: one field and its new value ('' when it has none). */
  | { kind: 'X'; field: PromptContextField; value: string }
  /** The host's own event: the working directory relative to the worktree root, after each P. */
  | { kind: 'W'; relativePath: string | undefined }
  /**
   * The host's own event: the name of the process in the terminal's foreground (from Herdr Core),
   * '' when the shell is in front again. Names what runs past aliases, functions and scripts.
   */
  | { kind: 'F'; program: string }

/** Ctrl+Alt+Shift+F12: the PowerShell wrapper inserts the text between two of these in one step. */
const INSERT_KEY = '\x1b[24;8~'

/** What the command input writes to the terminal to run `command`. */
export function commandPayload(
  command: string,
  inserts: boolean,
  /** The shell reads paste marks; the bash 3.2 that macOS ships runs `0~` instead. */
  pasteMarks = true
): string {
  if (inserts) return `${INSERT_KEY}${command}${INSERT_KEY}\r`
  // Such a shell runs the lines one by one, and takes a key after Ctrl+V as plain text.
  // oxlint-disable-next-line no-control-regex
  if (!pasteMarks) return `${command.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '\x16$&')}\r`
  // A multi-line command goes in as one bracketed paste so the shell runs it as typed. So does one
  // with a tab or another control character, which the shell would otherwise take as a key: a
  // pasted tab asked for completions instead of reaching the command.
  // oxlint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(command) ? `\x1b[200~${command}\x1b[201~\r` : `${command}\r`
}

/** Parses the body of one OSC 6974 sequence (`<kind>;<payload>`). */
export function parseShellEvent(data: string): ShellEvent | null {
  const separator = data.indexOf(';')
  const kind = separator < 0 ? data : data.slice(0, separator)
  const payload = separator < 0 ? '' : data.slice(separator + 1)
  switch (kind) {
    case 'S': {
      const [shell = '', promptMode = '', extra] = payload.split(';')
      return { kind, shell, promptMode, ...(extra === 'insert' ? { inserts: true as const } : {}) }
    }
    case 'A':
      return { kind }
    case 'C':
      return { kind, command: payload }
    case 'D': {
      if (!/^\d{1,3}$/.test(payload)) return null
      return { kind, exitCode: Number(payload) }
    }
    case 'P':
      // A POSIX folder, or on Windows a drive (C:\) or UNC (\\server\share) folder.
      return payload.startsWith('/') || /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(payload)
        ? { kind, cwd: payload }
        : null
    case 'G':
      return { kind, branch: payload.trim() }
    case 'N':
      return { kind, version: payload.trim() }
    case 'X': {
      const equals = payload.indexOf('=')
      const field = payload.slice(0, Math.max(0, equals))
      return equals > 0 && isPromptContextField(field)
        ? { kind, field, value: payload.slice(equals + 1).trim() }
        : null
    }
    case 'F':
      // A bare executable name; anything else (a path, arguments) is not one the host sends.
      return /^(?:[A-Za-z0-9][A-Za-z0-9_.+-]{0,127})?$/.test(payload)
        ? { kind, program: payload }
        : null
    case 'W':
      // '' is outside the worktree, '.' its root, anything else a relative path.
      if (payload === '') return { kind, relativePath: undefined }
      if (payload === '.') return { kind, relativePath: '' }
      return payload.startsWith('/') || payload.split('/').includes('..')
        ? null
        : { kind, relativePath: payload }
    default:
      return null
  }
}

type BlockState = 'prompt' | 'running' | 'done'

type GridBlock = {
  readonly id: number
  state: BlockState
  /** The prompt line (where the command line is echoed). */
  prompt: IMarker
  /** First output line, set when the command starts. */
  output?: IMarker
  /** The line the next prompt starts on, set when the command finishes. */
  end?: IMarker
  /** The output's last line has text before the next prompt (no trailing newline). */
  endPartial?: boolean
  command?: string
  cwd?: string
  branch?: string
  startedAt?: number
  durationMs?: number
  exitCode?: number
  decoration?: IDecoration
  /** What `decoration` was drawn for (decorateBlock). */
  frame?: string
}

export type BlockSnapshot = Readonly<{
  id: number
  state: BlockState
  command?: string
  cwd?: string
  branch?: string
  exitCode?: number
  durationMs?: number
  startedAt?: number
  /** Buffer lines (absolute), end exclusive; -1 when scrolled out of the buffer. */
  top: number
  bottom: number
}>

type BlockTerminal = Pick<Terminal, 'registerMarker' | 'registerDecoration' | 'buffer' | 'cols'>

export type BlockTracker = {
  /** Feeds one verified event; returns true when the blocks changed. */
  apply(event: ShellEvent, now?: number): boolean
  blocks(): readonly BlockSnapshot[]
  /** The newest block, if any. */
  current(): BlockSnapshot | undefined
  /** The block covering an absolute buffer line. */
  blockAt(line: number): BlockSnapshot | undefined
  commandText(id: number): string | undefined
  outputText(id: number): string | undefined
  /** Re-applies decoration state (selection, size) after a change. */
  decorate(selectedId: number | undefined): void
  /** Grows the running block's frame to the output written so far. */
  refreshCurrent(): void
  /** Frames show only in Adea view; blocks are tracked either way. */
  setFramesVisible(visible: boolean): void
  latestCwd(): string | undefined
  /** Undefined until the shell reports; empty in a folder outside any repository. */
  latestBranch(): string | undefined
  /** The Node.js version on the shell's PATH, when it has one. */
  nodeVersion(): string | undefined
  /** The prompt context the wrapper last reported (environments, git status, cluster, …). */
  context(): PromptContext
  shell(): { shell: string; promptMode: string; inserts: boolean } | undefined
  /** Forgets every block; what the shell reported about itself stays. */
  clear(): void
}

const MAX_BLOCKS = 500

function lineOf(marker: IMarker | undefined): number {
  return marker && !marker.isDisposed ? marker.line : -1
}

/**
 * xterm finds the decoration to remove by its marker's line, among all of them in line order, but
 * sets a marker's line to -1 before it lets the decoration go. Any frame that was not the topmost
 * was then never found, so each screen clear left the frames it erased behind for good. The marker
 * keeps the line it had instead; `isDisposed` still says that it is gone (`lineOf`).
 */
function keepLastLine(marker: IMarker): void {
  let line = marker.line
  Object.defineProperty(marker, 'line', {
    get: () => line,
    set(next: number) {
      if (!marker.isDisposed) line = next
    },
  })
}

export function createBlockTracker(terminal: BlockTerminal): BlockTracker {
  let nextId = 1
  let blocks: GridBlock[] = []
  let cwd: string | undefined
  let branch: string | undefined
  let nodeVersion: string | undefined
  let context: PromptContext = {}
  let shell: { shell: string; promptMode: string; inserts: boolean } | undefined
  let selected: number | undefined
  let framesVisible = true

  function bottomOf(block: GridBlock, index: number): number {
    const end = lineOf(block.end)
    if (end >= 0) {
      // A command whose output ended mid-line still owns that line.
      return end
    }
    const next = blocks[index + 1]
    if (next) return lineOf(next.prompt)
    const buffer = terminal.buffer.normal
    return buffer.baseY + buffer.cursorY + 1
  }

  function snapshot(block: GridBlock, index: number): BlockSnapshot {
    return {
      id: block.id,
      state: block.state,
      ...(block.command !== undefined ? { command: block.command } : {}),
      ...(block.cwd !== undefined ? { cwd: block.cwd } : {}),
      ...(block.branch !== undefined ? { branch: block.branch } : {}),
      ...(block.exitCode !== undefined ? { exitCode: block.exitCode } : {}),
      ...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}),
      ...(block.startedAt !== undefined ? { startedAt: block.startedAt } : {}),
      top: lineOf(block.prompt),
      bottom: bottomOf(block, index),
    }
  }

  function prune(): void {
    const kept: GridBlock[] = []
    const newest = blocks.at(-1)
    for (const block of blocks) {
      // A program that clears the screen and scrollback (an agent TUI redrawing after a resize, a
      // `clear` it runs) or writes past the scrollback takes the prompt line, and its marker, with
      // it. The newest block still says what the shell is doing until the next prompt: dropping it
      // read as "nothing runs", so the pane showed its command input over a running TUI and named
      // the shell instead of the agent.
      if (block.prompt.isDisposed && !(block === newest && block.state !== 'done')) {
        block.decoration?.dispose()
        block.output?.dispose()
        block.end?.dispose()
      } else kept.push(block)
    }
    while (kept.length > MAX_BLOCKS) {
      const old = kept.shift()!
      old.decoration?.dispose()
      old.prompt.dispose()
      old.output?.dispose()
      old.end?.dispose()
    }
    blocks = kept
  }

  /**
   * How far above the cursor `command`, just echoed and entered, starts. The shell reports the line
   * breaks of a command as spaces, so its rows are counted by the text on them.
   */
  function echoedRows(command: string): number {
    const buffer = terminal.buffer.normal
    const output = buffer.baseY + buffer.cursorY
    const textOf = (line: number) =>
      buffer.getLine(line)?.translateToString(true).replace(/\s/g, '') ?? ''
    let row = Math.max(0, output - 1)
    let left = command.replace(/\s/g, '').length - textOf(row).length
    // Up to the command's first row; an empty row above is no part of it.
    while (row > 0 && (buffer.getLine(row)?.isWrapped || (left > 0 && textOf(row - 1) !== '')))
      left -= textOf(--row).length
    return output - row
  }

  function pushPrompt(rowsFromCursor: number): boolean {
    const marker = terminal.registerMarker(rowsFromCursor)
    if (!marker) return false
    keepLastLine(marker)
    blocks.push({
      id: nextId++,
      state: 'prompt',
      prompt: marker,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(branch ? { branch } : {}),
    })
    return true
  }

  function decorateBlock(block: GridBlock, index: number): void {
    const drop = () => {
      block.decoration?.dispose()
      block.decoration = undefined
    }
    const top = lineOf(block.prompt)
    if (!framesVisible || top < 0) return drop()
    // ADEA view's wrapper leaves one blank row after each finished block. Each frame takes half of
    // the row above it and half of the row below it, so the space over the command equals the space
    // under the output, and two frames meet in the middle of the row between them.
    const adea = shell?.promptMode === 'adea'
    const closed = adea && block.state === 'done' && lineOf(block.end) >= 0
    const bottom = bottomOf(block, index) + (closed ? 1 : 0)
    const height = Math.max(1, Math.min(bottom - top, 1000))
    // A shell's greeting or a line left with Ctrl+C has no blank row after it: the frame starts at
    // its own row there, so its border is not drawn through that text.
    const tight = adea && top > 0 && readLines(top - 1, top) !== ''
    // Every shell event passes over every block: a frame that would come out the same is kept, or
    // each command costs more than the one before it. One that scrolled out of view is made again,
    // which takes its hidden element off the page.
    const frame = [
      terminal.cols,
      height,
      adea,
      tight,
      block.state,
      block.exitCode,
      block.id === selected,
    ].join()
    const drawn = block.decoration
    if (
      drawn &&
      block.frame === frame &&
      !drawn.isDisposed &&
      drawn.element?.style.display !== 'none'
    )
      return
    drop()
    block.frame = frame
    const decoration = terminal.registerDecoration({
      marker: block.prompt,
      width: terminal.cols,
      height,
      layer: 'bottom',
    })
    if (!decoration) return
    block.decoration = decoration
    decoration.onRender((element) => {
      const rowPx = Number.parseFloat(element.style.height) / height
      element.style.translate = adea && !tight && rowPx > 0 ? `0 ${-(rowPx / 2)}px` : ''
      // xterm sets the height again before each render.
      if (tight && rowPx > 0) element.style.height = `${rowPx * (height - 0.5)}px`
      element.classList.add('dev-terminal-block-frame')
      element.dataset.state = block.state
      element.dataset.exit =
        block.exitCode === undefined ? '' : block.exitCode === 0 ? 'ok' : 'error'
      element.dataset.selected = block.id === selected ? 'true' : 'false'
      element.dataset.blockId = String(block.id)
    })
  }

  function redecorate(): void {
    prune()
    blocks.forEach((block, index) => decorateBlock(block, index))
  }

  function readLines(from: number, to: number): string {
    const buffer = terminal.buffer.normal
    const lines: string[] = []
    for (let line = from; line < to; line++) {
      const row = buffer.getLine(line)
      if (!row) continue
      const text = row.translateToString(true)
      if (row.isWrapped && lines.length > 0) lines[lines.length - 1] += text
      else lines.push(text)
    }
    while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
    return lines.join('\n')
  }

  return {
    apply(event, now = Date.now()) {
      // Blocks live on the normal screen; a full-screen program's events still update state.
      switch (event.kind) {
        case 'S':
          shell = {
            shell: event.shell,
            promptMode: event.promptMode,
            inserts: event.inserts === true,
          }
          return false
        case 'P':
          cwd = event.cwd
          return false
        case 'G':
          branch = event.branch
          return false
        case 'N':
          nodeVersion = /^v?\d+\.\d+/.test(event.version) ? event.version : undefined
          return false
        case 'X': {
          const rest = Object.fromEntries(
            Object.entries(context).filter(([field]) => field !== event.field)
          ) as PromptContext
          context = event.value === '' ? rest : { ...rest, [event.field]: event.value }
          return false
        }
        case 'W':
        case 'F':
          return false
        case 'A': {
          const last = blocks.at(-1)
          // An empty Enter leaves a prompt block without a command: it is replaced.
          if (last && last.state === 'prompt') {
            last.decoration?.dispose()
            last.prompt.dispose()
            blocks.pop()
          }
          if (!pushPrompt(0)) return false
          redecorate()
          return true
        }
        case 'C': {
          // A new shell draws its first prompt before a pane has attached to hear of it; the host
          // names the shell to the pane all the same.
          // Nor is a prompt reported that Ctrl+C reached while the shell was drawing it.
          const last = blocks.at(-1)
          if (shell && (!last || last.state === 'done')) pushPrompt(-echoedRows(event.command))
          const block = blocks.at(-1)
          if (!block || block.state !== 'prompt') return false
          block.state = 'running'
          block.command = event.command
          block.startedAt = now
          block.output = terminal.registerMarker(0)
          // A pane that attaches hears of the prompt before Core paints the screen, and that paint
          // clears the prompt's marker: the first command would run with no frame around it.
          if (block.prompt.isDisposed)
            block.prompt = terminal.registerMarker(-echoedRows(event.command)) ?? block.prompt
          redecorate()
          return true
        }
        case 'D': {
          const block = blocks.at(-1)
          if (!block || block.state !== 'running') return false
          block.state = 'done'
          block.exitCode = event.exitCode
          block.durationMs = Math.max(0, now - (block.startedAt ?? now))
          block.end = terminal.registerMarker(0)
          block.endPartial = terminal.buffer.normal.cursorX > 0
          redecorate()
          return true
        }
      }
    },
    blocks: () => blocks.map(snapshot),
    current() {
      const index = blocks.length - 1
      return index < 0 ? undefined : snapshot(blocks[index]!, index)
    },
    blockAt(line) {
      for (let index = blocks.length - 1; index >= 0; index--) {
        const block = blocks[index]!
        const top = lineOf(block.prompt)
        if (top >= 0 && line >= top && line < Math.max(top + 1, bottomOf(block, index)))
          return snapshot(block, index)
      }
      return undefined
    },
    commandText: (id) => blocks.find((block) => block.id === id)?.command,
    outputText(id) {
      const index = blocks.findIndex((block) => block.id === id)
      const block = blocks[index]
      if (!block) return undefined
      const from = lineOf(block.output)
      if (from < 0) return block.state === 'prompt' ? undefined : ''
      const end = lineOf(block.end)
      const to = end >= 0 ? (block.endPartial ? end + 1 : end) : bottomOf(block, index)
      return readLines(from, to)
    },
    decorate(selectedId) {
      selected = selectedId
      redecorate()
    },
    setFramesVisible(visible) {
      if (visible === framesVisible) return
      framesVisible = visible
      redecorate()
    },
    refreshCurrent() {
      const index = blocks.length - 1
      const block = blocks[index]
      if (block && block.state !== 'done') decorateBlock(block, index)
    },
    latestCwd: () => cwd,
    latestBranch: () => branch,
    nodeVersion: () => nodeVersion,
    context: () => context,
    shell: () => shell,
    clear() {
      for (const block of blocks) {
        block.decoration?.dispose()
        block.prompt.dispose()
        block.output?.dispose()
        block.end?.dispose()
      }
      blocks = []
    },
  }
}

/** One block as Markdown: the local "share" (no link leaves the device). */
export function blockMarkdown(
  block: Pick<BlockSnapshot, 'command' | 'exitCode' | 'durationMs' | 'cwd'>,
  output: string
): string {
  const facts = [
    block.cwd ? `in \`${block.cwd}\`` : undefined,
    block.exitCode !== undefined ? `exit ${block.exitCode}` : undefined,
    block.durationMs !== undefined ? formatDuration(block.durationMs) : undefined,
  ].filter(Boolean)
  const fence = output.includes('```') ? '````' : '```'
  return [
    `${fence}console`,
    `$ ${block.command ?? ''}`,
    ...(output === '' ? [] : [output]),
    fence,
    ...(facts.length > 0 ? [facts.join(' · ')] : []),
  ].join('\n')
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = ms / 1000
  // Below the half second that rounds up to a minute, so 59.6 s reads 1m 0s and never 60s.
  if (seconds < 59.5)
    return `${seconds < 10 && !Number.isInteger(seconds) ? seconds.toFixed(1) : Math.round(seconds)}s`
  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  if (minutes < 60) return `${minutes}m ${rest}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** A path with the home directory shortened to ~ when the home is known. */
export function displayPath(path: string, home?: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`
  const match = /^\/(?:Users|home)\/[^/]+/.exec(path)
  if (match) return `~${path.slice(match[0].length)}`
  return path
}

/** The last segment of a path, the folder the shell is in ('~' for home, '/' for the root). */
export function folderName(path: string): string {
  const shown = displayPath(path)
  if (shown === '~' || shown === '/') return shown
  const trimmed = shown.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || shown
}

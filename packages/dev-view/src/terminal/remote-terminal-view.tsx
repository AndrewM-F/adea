// A terminal for a small screen (adea#407): the grid alone, with the app's theme and typeface, touch
// scrolling and a bounded scrollback. The bytes come from a session on another machine, already
// filtered; the host page owns the connection, the touch keys and pasting. The Dev view's own pane
// (terminal-pane.tsx) keeps the desktop's command blocks, search and link handling.
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { onSettled } from 'solid-js'

import { createCellFitWatch, readCellSize } from './cell-fit'
import { createTerminalFontBinding, observeTerminalTheme } from './theme-binding'
import './remote-terminal-view.css'

/** Lines kept above the screen. A phone holds a working history, not a session's whole log. */
export const REMOTE_TERMINAL_SCROLLBACK = 2_000
/** A resize is told once the size rests, so a keyboard sliding in is one resize. */
const RESIZE_SETTLE_MS = 120

export type RemoteTerminalSurface = Readonly<{
  write(bytes: Uint8Array): void
  /** Focuses the grid, which opens a phone's keyboard. */
  focus(): void
  blur(): void
  /** The program asked for application cursor keys. */
  applicationCursor(): boolean
  bracketedPaste(): boolean
  /** The screen and its scrollback as plain text, for the system's own text selection. */
  text(): string
  scrollToEnd(): void
}>

export type RemoteTerminalViewProps = Readonly<{
  label: string
  /** The id of the text that says how to leave (Ctrl+Shift+M). */
  describedBy?: string
  /** The program takes no input from here: it is only shown. */
  readOnly?: boolean
  onReady: (surface: RemoteTerminalSurface) => void
  /** Typed text, and the terminal's own answers to the program's questions. */
  onInput: (text: string) => void
  /** Text pasted into the grid, as the clipboard had it. */
  onPaste: (text: string) => void
  onResize: (cols: number, rows: number) => void
  /** Ctrl+Shift+M: the program reads Tab and Escape, so leaving by keyboard has a key of its own. */
  onLeave: () => void
}>

export function RemoteTerminalView(props: RemoteTerminalViewProps) {
  let host: HTMLDivElement | undefined
  onSettled(() => {
    const element = host!
    const terminal = new Terminal({
      scrollback: REMOTE_TERMINAL_SCROLLBACK,
      disableStdin: props.readOnly === true,
      cursorBlink: false,
      // As in the desktop pane: printed text is moved until it reads at 4.5:1 on its cell.
      minimumContrastRatio: 4.5,
      // A link in another machine's output is never opened from a tap on the grid.
      linkHandler: { activate: () => undefined },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(element)
    terminal.textarea?.setAttribute('aria-label', props.label)
    if (props.describedBy) terminal.textarea?.setAttribute('aria-describedby', props.describedBy)
    else if (!props.readOnly)
      terminal.textarea?.setAttribute('aria-description', 'Ctrl+Shift+M leaves the terminal')
    // The program reads Tab and Escape, so leaving takes a key of its own.
    terminal.attachCustomKeyEventHandler((event) => {
      // Nothing typed in a view-only terminal reaches the program, so Tab moves on as elsewhere.
      if (props.readOnly && event.key === 'Tab') return false
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return true
      if (event.code !== 'KeyM') return true
      event.preventDefault()
      if (event.type === 'keydown') props.onLeave()
      return false
    })

    let settle: ReturnType<typeof setTimeout> | undefined
    let told = ''
    const refit = () => {
      if (!element.isConnected || element.clientWidth === 0 || element.clientHeight === 0) return
      cells.fitting()
      fit.fit()
      clearTimeout(settle)
      settle = setTimeout(() => {
        const size = `${terminal.cols}x${terminal.rows}`
        if (size === told) return
        told = size
        props.onResize(terminal.cols, terminal.rows)
      }, RESIZE_SETTLE_MS)
    }
    const cells = createCellFitWatch({ read: () => readCellSize(terminal), refit: () => refit() })
    const font = createTerminalFontBinding(element.ownerDocument.fonts, (typography) => {
      terminal.options.fontFamily = typography.fontFamily
      terminal.options.fontSize = typography.fontSize
      refit()
    })
    const stopTheme = observeTerminalTheme(element, (theme, styles) => {
      terminal.options.theme = theme
      font.update(styles)
    })
    const rendered = terminal.onRender(() => cells.check())
    const typed = terminal.onData((data) => {
      if (!props.readOnly) props.onInput(data)
    })
    const observer = new ResizeObserver(() => refit())
    observer.observe(element)

    // A paste is the page's to confirm, so xterm never sees it.
    const paste = (event: ClipboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const text = event.clipboardData?.getData('text/plain')
      if (text && !props.readOnly) props.onPaste(text)
    }
    element.addEventListener('paste', paste, { capture: true })
    const stopTouch = scrollByTouch(element)

    props.onReady({
      write: (bytes) => terminal.write(bytes),
      focus: () => terminal.focus(),
      blur: () => terminal.blur(),
      applicationCursor: () => terminal.modes.applicationCursorKeysMode,
      bracketedPaste: () => terminal.modes.bracketedPasteMode,
      text: () => bufferText(terminal),
      scrollToEnd: () => terminal.scrollToBottom(),
    })
    refit()
    return () => {
      clearTimeout(settle)
      stopTouch()
      element.removeEventListener('paste', paste, { capture: true })
      observer.disconnect()
      typed.dispose()
      rendered.dispose()
      stopTheme()
      font.dispose()
      terminal.dispose()
    }
  })
  return <div ref={(element) => (host = element)} class="dev-remote-terminal" />
}

/** The buffer as text: wrapped rows joined, trailing blank rows dropped. */
export function bufferText(terminal: Pick<Terminal, 'buffer'>): string {
  const buffer = terminal.buffer.active
  const lines: string[] = []
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text
    else lines.push(text)
  }
  return lines.join('\n').trimEnd()
}

/**
 * A finger's drag as wheel events at the same spot, which xterm turns into what the program
 * expects: its scrollback, a full-screen program's mouse wheel, or its arrow keys.
 */
function scrollByTouch(element: HTMLElement): () => void {
  let last: number | undefined
  const start = (event: TouchEvent) => {
    last = event.touches.length === 1 ? event.touches[0]!.clientY : undefined
  }
  const move = (event: TouchEvent) => {
    const touch = event.touches[0]
    if (last === undefined || !touch || event.touches.length !== 1) return
    const deltaY = last - touch.clientY
    if (deltaY === 0) return
    last = touch.clientY
    event.preventDefault()
    const target = element.querySelector('.xterm-screen') ?? element
    target.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: touch.clientX,
        clientY: touch.clientY,
        bubbles: true,
        cancelable: true,
      })
    )
  }
  const end = () => (last = undefined)
  element.addEventListener('touchstart', start, { passive: true })
  element.addEventListener('touchmove', move, { passive: false })
  element.addEventListener('touchend', end)
  element.addEventListener('touchcancel', end)
  return () => {
    element.removeEventListener('touchstart', start)
    element.removeEventListener('touchmove', move)
    element.removeEventListener('touchend', end)
    element.removeEventListener('touchcancel', end)
  }
}

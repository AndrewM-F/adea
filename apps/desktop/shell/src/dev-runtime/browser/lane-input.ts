// The pane's input batches, decoded and turned into CDP Input commands.
//
// The pane coalesces its pointer moves and wheel deltas per display frame and sends one batch per
// frame: `{ kind: 'batch', seq, events }`. Every event is checked and bounded here before it can
// become a CDP call, and the engine sends the calls in order without waiting on each reply.
import { NAMED_KEY_DEFINITIONS, printableKeyCode } from './chrome-pipe'

const COORDINATE_MAX = 4096
const WHEEL_DELTA_MAX = 10_000
const TEXT_MAX = 4096
const COMPOSE_MAX = 512
const CREDENTIAL_MAX = 512
/** Events one batch may carry; the pane splits a longer run into several batches. */
export const INPUT_BATCH_EVENTS_MAX = 64

export type LaneInputEvent =
  | Readonly<{ t: 'move'; x: number; y: number; buttons: number; modifiers: number }>
  | Readonly<{
      t: 'down' | 'up'
      x: number
      y: number
      button: 'left' | 'middle' | 'right'
      buttons: number
      clickCount: number
      modifiers: number
    }>
  | Readonly<{ t: 'wheel'; x: number; y: number; dx: number; dy: number; modifiers: number }>
  | Readonly<{
      t: 'key'
      type: 'down' | 'up'
      key: string
      code: string
      keyCode: number
      text?: string
      modifiers: number
      location: number
    }>
  | Readonly<{ t: 'text'; text: string }>
  /** Text an input method is still composing (an empty one gives it up); `text` commits it. */
  | Readonly<{ t: 'compose'; text: string }>
  /** The person's answer to a page that asked for a name and password. */
  | Readonly<{ t: 'sign-in'; id: string; username: string; password: string }>
  | Readonly<{ t: 'copy'; id: number; cut: boolean }>
  | Readonly<{ t: 'popup'; id: string; choice: unknown }>

export type LaneInputBatch = Readonly<{ seq: number; events: readonly LaneInputEvent[] }>

const number = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined
const integer = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
const shortText = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined

const BUTTONS = ['left', 'middle', 'right'] as const

/** One event of a batch, or undefined when it is malformed or out of bounds. */
export function parseLaneInputEvent(value: unknown): LaneInputEvent | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const event = value as Record<string, unknown>
  const modifiers = integer(event.m, 0, 15, 0)
  const x = number(event.x, 0, COORDINATE_MAX)
  const y = number(event.y, 0, COORDINATE_MAX)
  switch (event.t) {
    case 'move':
      if (x === undefined || y === undefined) return undefined
      return { t: 'move', x, y, buttons: integer(event.b, 0, 7, 0), modifiers }
    case 'down':
    case 'up': {
      if (x === undefined || y === undefined) return undefined
      const button = BUTTONS[integer(event.button, 0, 2, 0)]!
      return {
        t: event.t,
        x,
        y,
        button,
        buttons: integer(event.b, 0, 7, 0),
        clickCount: integer(event.n, 1, 3, 1),
        modifiers,
      }
    }
    case 'wheel': {
      const dx = number(event.dx, -WHEEL_DELTA_MAX, WHEEL_DELTA_MAX)
      const dy = number(event.dy, -WHEEL_DELTA_MAX, WHEEL_DELTA_MAX)
      if (x === undefined || y === undefined || dx === undefined || dy === undefined)
        return undefined
      return { t: 'wheel', x, y, dx, dy, modifiers }
    }
    case 'key': {
      const key = shortText(event.key, 64)
      if (!key || (event.type !== 'down' && event.type !== 'up')) return undefined
      const text = shortText(event.text, 8)
      return {
        t: 'key',
        type: event.type,
        key,
        code: shortText(event.code, 64) ?? '',
        keyCode: integer(event.kc, 0, 255, 0),
        ...(text ? { text } : {}),
        modifiers,
        location: integer(event.loc, 0, 3, 0),
      }
    }
    case 'text': {
      const text = shortText(event.text, TEXT_MAX)
      return text ? { t: 'text', text } : undefined
    }
    case 'compose':
      return typeof event.text === 'string' && event.text.length <= COMPOSE_MAX
        ? { t: 'compose', text: event.text }
        : undefined
    case 'sign-in':
      return typeof event.id === 'string' &&
        /^s\d{1,9}$/.test(event.id) &&
        typeof event.username === 'string' &&
        event.username.length <= CREDENTIAL_MAX &&
        typeof event.password === 'string' &&
        event.password.length <= CREDENTIAL_MAX
        ? { t: 'sign-in', id: event.id, username: event.username, password: event.password }
        : undefined
    case 'copy':
      return {
        t: 'copy',
        id: integer(event.id, 0, Number.MAX_SAFE_INTEGER, 0),
        cut: event.cut === true,
      }
    case 'popup':
      return typeof event.id === 'string' && /^p\d{1,9}$/.test(event.id)
        ? { t: 'popup', id: event.id, choice: event.choice }
        : undefined
    default:
      return undefined
  }
}

/** A `batch` input as its sequence and events; malformed events are dropped, order kept. */
export function parseLaneInputBatch(value: Record<string, unknown>): LaneInputBatch | undefined {
  if (value.kind !== 'batch' || !Array.isArray(value.events)) return undefined
  const seq = integer(value.seq, 0, Number.MAX_SAFE_INTEGER, -1)
  if (seq < 0 || value.events.length > INPUT_BATCH_EVENTS_MAX) return undefined
  const events = value.events.flatMap((entry) => {
    const event = parseLaneInputEvent(entry)
    return event ? [event] : []
  })
  return { seq, events }
}

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8 (the pane sends the same bits). */
const ALT = 1
const CTRL = 2
const META = 4
const SHIFT = 8

/**
 * macOS editing commands for a key, as Chrome runs them from the app menu and the key bindings
 * there. Headless Chrome has neither, so on macOS a page's Cmd+A or Option+Left does nothing
 * unless the key event names its command. Elsewhere the renderer maps Ctrl shortcuts itself, and
 * naming the command too would run it twice.
 */
export function macEditingCommands(key: string, modifiers: number): string[] {
  const meta = (modifiers & META) !== 0
  const alt = (modifiers & ALT) !== 0
  const shift = (modifiers & SHIFT) !== 0
  const select = shift ? 'AndModifySelection' : ''
  const lower = key.length === 1 ? key.toLowerCase() : key
  if (meta && !alt) {
    if (lower === 'a') return ['selectAll']
    if (lower === 'c') return ['copy']
    if (lower === 'x') return ['cut']
    if (lower === 'z') return [shift ? 'redo' : 'undo']
    if (key === 'ArrowLeft') return [`moveToBeginningOfLine${select}`]
    if (key === 'ArrowRight') return [`moveToEndOfLine${select}`]
    if (key === 'ArrowUp') return [`moveToBeginningOfDocument${select}`]
    if (key === 'ArrowDown') return [`moveToEndOfDocument${select}`]
    if (key === 'Backspace') return ['deleteToBeginningOfLine']
    if (key === 'Delete') return ['deleteToEndOfLine']
  }
  if (alt && !meta) {
    if (key === 'ArrowLeft') return [`moveWordLeft${select}`]
    if (key === 'ArrowRight') return [`moveWordRight${select}`]
    if (key === 'Backspace') return ['deleteWordBackward']
    if (key === 'Delete') return ['deleteWordForward']
  }
  return []
}

/** The CDP call one event becomes, or undefined for events the engine answers itself. */
export function cdpInputFor(
  event: LaneInputEvent,
  platform: NodeJS.Platform
): Readonly<{ method: string; params: Record<string, unknown> }> | undefined {
  switch (event.t) {
    case 'move':
      return {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          x: event.x,
          y: event.y,
          // Chrome drags (a selection, a slider, a draggable card) only with the button named.
          button:
            event.buttons & 1
              ? 'left'
              : event.buttons & 2
                ? 'right'
                : event.buttons & 4
                  ? 'middle'
                  : 'none',
          buttons: event.buttons,
          modifiers: event.modifiers,
        },
      }
    case 'down':
    case 'up':
      return {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: event.t === 'down' ? 'mousePressed' : 'mouseReleased',
          x: event.x,
          y: event.y,
          button: event.button,
          buttons: event.buttons,
          clickCount: event.clickCount,
          modifiers: event.modifiers,
        },
      }
    case 'wheel':
      return {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseWheel',
          x: event.x,
          y: event.y,
          deltaX: event.dx,
          deltaY: event.dy,
          modifiers: event.modifiers,
        },
      }
    case 'key': {
      const named = NAMED_KEY_DEFINITIONS[event.key]
      const keyCode = event.keyCode || named?.keyCode || printableKeyCode(event.key)
      const code = event.code || named?.code || ''
      // A shortcut types nothing: Ctrl/Cmd with a letter is a command, not text.
      const shortcut = (event.modifiers & (CTRL | META)) !== 0
      const text = shortcut ? undefined : (event.text ?? named?.text)
      if (event.type === 'up')
        return {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyUp',
            key: event.key,
            code,
            windowsVirtualKeyCode: keyCode,
            modifiers: event.modifiers,
            location: event.location,
          },
        }
      const commands = platform === 'darwin' ? macEditingCommands(event.key, event.modifiers) : []
      return {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: text ? 'keyDown' : 'rawKeyDown',
          key: event.key,
          code,
          windowsVirtualKeyCode: keyCode,
          modifiers: event.modifiers,
          location: event.location,
          ...(text ? { text, unmodifiedText: text } : {}),
          ...(commands.length > 0 ? { commands } : {}),
        },
      }
    }
    case 'compose':
      return {
        method: 'Input.imeSetComposition',
        params: {
          text: event.text,
          selectionStart: event.text.length,
          selectionEnd: event.text.length,
        },
      }
    case 'text':
      return { method: 'Input.insertText', params: { text: event.text } }
    default:
      return undefined
  }
}

/** The newest batch a frame reflects: the newest one Chrome had handled before it drew the frame. */
export function reflectedInputSequence(
  handled: readonly Readonly<{ seq: number; at: number }>[],
  frameDrawnAt: number
): number | undefined {
  let reflected: number | undefined
  for (const entry of handled)
    if (entry.at <= frameDrawnAt && (reflected === undefined || entry.seq > reflected))
      reflected = entry.seq
  return reflected
}

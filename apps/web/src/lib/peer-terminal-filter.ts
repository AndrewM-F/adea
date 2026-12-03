// Output from a terminal on a controlled machine (adea#315) is rendered by this machine's terminal
// emulator, so the controlled side could send escape sequences that act on this machine rather
// than draw text: OSC 52 writes this machine's clipboard, OSC 8 shows links that point elsewhere
// than they read, OSC 7 and the notification OSCs reach the app, and DCS, APC, PM and SOS strings
// (tmux passthrough, graphics, private protocols) carry more of the same. This filter keeps only
// the OSCs that change the pane itself (window title, palette colors, prompt marks) and blanks
// every other OSC and every DCS, APC, PM and SOS string (round-2 N6). The 8-bit C1 forms, which an
// emulator reads from their UTF-8 encoding, are handled like their ESC forms.
//
// Each blanked byte becomes a NUL, which an emulator ignores, so the stream keeps its length and
// frame sequences still count the machine's bytes. A sequence cut across two reads is held until
// it can be decided; the next frame starts where the last one ended.

const ESC = 0x1b
const BEL = 0x07
const CAN = 0x18
const SUB = 0x1a
/** The first byte of a UTF-8 encoded C1 control (U+0080 to U+00BF). */
const C1_LEAD = 0xc2
const C1_ST = 0x9c
const C1_OSC = 0x9d
/** DCS, SOS, PM and APC, as 8-bit C1 controls. */
const C1_STRINGS: ReadonlySet<number> = new Set([0x90, 0x98, 0x9e, 0x9f])
/** DCS, SOS, PM and APC after ESC: `P`, `X`, `^`, `_`. */
const ESC_STRINGS: ReadonlySet<number> = new Set([0x50, 0x58, 0x5e, 0x5f])
/** Titles (0, 1, 2), palette and default colors (4, 10, 11, 12 and their resets), prompt marks. */
const KEPT_OSC: ReadonlySet<number> = new Set([0, 1, 2, 4, 10, 11, 12, 104, 110, 111, 112, 133])
const MAX_OSC_DIGITS = 5

type State = 'ground' | 'esc' | 'c1' | 'osc' | 'drop' | 'drop-esc' | 'drop-c1'

export type PeerOutputFilter = Readonly<{
  /** The bytes now decided: blanked where a sequence was dropped, held back where undecided. */
  push(bytes: Uint8Array): Uint8Array
  /** At the end of the stream: what was still held, blanked (it never completed). */
  flush(): Uint8Array
}>

export function createPeerOutputFilter(): PeerOutputFilter {
  let state: State = 'ground'
  let held: number[] = []
  let digits = ''
  let out: number[] = []
  const emit = (...values: number[]) => {
    for (const value of values) out.push(value)
  }
  const blank = (count: number) => {
    for (let i = 0; i < count; i += 1) out.push(0)
  }

  const step = (byte: number): void => {
    switch (state) {
      case 'ground':
        if (byte === ESC || byte === C1_LEAD) {
          held = [byte]
          state = byte === ESC ? 'esc' : 'c1'
        } else emit(byte)
        return
      case 'esc':
        if (byte === 0x5d) {
          held.push(byte)
          digits = ''
          state = 'osc'
        } else if (ESC_STRINGS.has(byte)) {
          blank(held.length + 1)
          held = []
          state = 'drop'
        } else if (byte === ESC || byte === C1_LEAD) {
          emit(...held)
          held = [byte]
          state = byte === ESC ? 'esc' : 'c1'
        } else {
          emit(...held, byte)
          held = []
          state = 'ground'
        }
        return
      case 'c1':
        if (byte === C1_OSC) {
          held.push(byte)
          digits = ''
          state = 'osc'
        } else if (C1_STRINGS.has(byte)) {
          blank(held.length + 1)
          held = []
          state = 'drop'
        } else if (byte === ESC || byte === C1_LEAD) {
          emit(...held)
          held = [byte]
          state = byte === ESC ? 'esc' : 'c1'
        } else {
          emit(...held, byte)
          held = []
          state = 'ground'
        }
        return
      case 'osc': {
        if (byte >= 0x30 && byte <= 0x39 && digits.length < MAX_OSC_DIGITS) {
          held.push(byte)
          digits += String.fromCharCode(byte)
          return
        }
        // The number is complete (or is not one): keep the sequence or blank it, then read this
        // byte as the decided state would.
        const keep =
          digits !== '' &&
          (byte === 0x3b || byte === BEL || byte === ESC || byte === C1_LEAD) &&
          KEPT_OSC.has(Number(digits))
        if (keep) {
          // The rest of a kept OSC is plain text to this filter, so any introducer inside it is
          // still read and decided here.
          emit(...held)
          state = 'ground'
        } else {
          blank(held.length)
          state = 'drop'
        }
        held = []
        step(byte)
        return
      }
      case 'drop':
        if (byte === BEL || byte === CAN || byte === SUB) {
          blank(1)
          state = 'ground'
        } else if (byte === ESC) {
          held = [byte]
          state = 'drop-esc'
        } else if (byte === C1_LEAD) {
          held = [byte]
          state = 'drop-c1'
        } else blank(1)
        return
      case 'drop-esc':
        if (byte === 0x5c) {
          blank(2)
          held = []
          state = 'ground'
        } else if (byte === ESC) {
          // The first ESC only ended the string (tmux doubles ESC inside its passthrough); the
          // second may begin a new sequence.
          blank(1)
          held = [byte]
          state = 'esc'
        } else {
          // ESC ends the string and begins a new sequence.
          state = 'esc'
          step(byte)
        }
        return
      case 'drop-c1':
        if (byte === C1_ST) {
          blank(2)
          held = []
          state = 'ground'
        } else if (byte >= 0x80 && byte <= 0x9f) {
          // Any other C1 control ends the string too, and may begin a new one.
          state = 'c1'
          step(byte)
        } else {
          // A character in U+00A0 to U+00BF: part of the dropped string.
          blank(2)
          held = []
          state = 'drop'
        }
    }
  }

  return {
    push(bytes) {
      out = []
      for (const byte of bytes) step(byte)
      return Uint8Array.from(out)
    },
    flush() {
      out = []
      blank(held.length)
      held = []
      state = 'ground'
      return Uint8Array.from(out)
    },
  }
}

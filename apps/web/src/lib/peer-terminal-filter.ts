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
const OSC = 0x5d
const ST_FINAL = 0x5c
const OSC_SEPARATOR = 0x3b
const MAX_OSC_DIGITS = 5
/** An OSC introducer (ESC ] or C2 9D) plus at most five digits. */
const MAX_HELD = 2 + MAX_OSC_DIGITS

const GROUND = 0
const ESCAPE = 1
const C1_START = 2
const OSC_STATE = 3
const DROP = 4
const DROP_ESCAPE = 5
const DROP_C1 = 6

type State =
  | typeof GROUND
  | typeof ESCAPE
  | typeof C1_START
  | typeof OSC_STATE
  | typeof DROP
  | typeof DROP_ESCAPE
  | typeof DROP_C1

/** DCS, SOS, PM and APC after ESC: `P`, `X`, `^`, `_`. */
const isEscString = (byte: number): boolean =>
  byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f

/** DCS, SOS, PM and APC as 8-bit C1 controls. */
const isC1String = (byte: number): boolean =>
  byte === 0x90 || byte === 0x98 || byte === 0x9e || byte === 0x9f

/** Titles (0, 1, 2), palette and default colors (4, 10, 11, 12 and their resets), prompt marks. */
const isKeptOsc = (code: number): boolean => {
  switch (code) {
    case 0:
    case 1:
    case 2:
    case 4:
    case 10:
    case 11:
    case 12:
    case 104:
    case 110:
    case 111:
    case 112:
    case 133:
      return true
    default:
      return false
  }
}

export type PeerOutputFilter = Readonly<{
  /** The bytes now decided: blanked where a sequence was dropped, held back where undecided. */
  push(bytes: Uint8Array): Uint8Array
  /** At the end of the stream: what was still held, blanked (it never completed). */
  flush(): Uint8Array
}>

export function createPeerOutputFilter(): PeerOutputFilter {
  let state: State = GROUND
  // Introducers and OSC digits are the only bytes ever held; the fixed buffer removes per-sequence
  // array allocations from the hot path.
  const held = new Uint8Array(MAX_HELD)
  let heldLen = 0
  let oscCode = 0
  let oscDigits = 0

  return {
    push(bytes) {
      const len = bytes.length
      // The common unchanged case: ground state with no held bytes and no sequence introducer.
      if (state === GROUND && heldLen === 0) {
        if (bytes.indexOf(ESC) === -1 && bytes.indexOf(C1_LEAD) === -1) return bytes.slice()
      }

      // Each input byte and each byte held from an earlier read can leave at most one output byte.
      const out = new Uint8Array(len + heldLen)
      let outPos = 0
      let index = 0
      while (index < len) {
        const byte = bytes[index]!
        switch (state) {
          case GROUND:
            while (index < len) {
              const next = bytes[index]!
              if (next === ESC || next === C1_LEAD) {
                held[0] = next
                heldLen = 1
                state = next === ESC ? ESCAPE : C1_START
                index += 1
                break
              }
              out[outPos] = next
              outPos += 1
              index += 1
            }
            break
          case ESCAPE:
          case C1_START: {
            const isEsc = state === ESCAPE
            if (byte === (isEsc ? OSC : C1_OSC)) {
              held[heldLen] = byte
              heldLen += 1
              oscCode = 0
              oscDigits = 0
              state = OSC_STATE
              index += 1
            } else if (isEsc ? isEscString(byte) : isC1String(byte)) {
              outPos += heldLen + 1
              heldLen = 0
              state = DROP
              index += 1
            } else if (byte === ESC || byte === C1_LEAD) {
              for (let cursor = 0; cursor < heldLen; cursor += 1) {
                out[outPos] = held[cursor]!
                outPos += 1
              }
              held[0] = byte
              heldLen = 1
              state = byte === ESC ? ESCAPE : C1_START
              index += 1
            } else {
              for (let cursor = 0; cursor < heldLen; cursor += 1) {
                out[outPos] = held[cursor]!
                outPos += 1
              }
              heldLen = 0
              out[outPos] = byte
              outPos += 1
              state = GROUND
              index += 1
            }
            break
          }
          case OSC_STATE: {
            if (byte >= 0x30 && byte <= 0x39 && oscDigits < MAX_OSC_DIGITS) {
              held[heldLen] = byte
              heldLen += 1
              oscCode = oscCode * 10 + (byte - 0x30)
              oscDigits += 1
              index += 1
              break
            }
            // The number is complete (or is not one): keep the sequence or blank it, then read this
            // byte as the decided state would.
            const keep =
              oscDigits > 0 &&
              (byte === OSC_SEPARATOR || byte === BEL || byte === ESC || byte === C1_LEAD) &&
              isKeptOsc(oscCode)
            if (keep) {
              // The rest of a kept OSC is plain text to this filter, so any introducer inside it is
              // still read and decided here.
              for (let cursor = 0; cursor < heldLen; cursor += 1) {
                out[outPos] = held[cursor]!
                outPos += 1
              }
              heldLen = 0
              state = GROUND
            } else {
              // Blanked bytes stay zero in the fresh output buffer.
              outPos += heldLen
              heldLen = 0
              state = DROP
            }
            break
          }
          case DROP:
            if (byte === BEL || byte === CAN || byte === SUB) {
              outPos += 1
              state = GROUND
            } else if (byte === ESC) {
              held[0] = byte
              heldLen = 1
              state = DROP_ESCAPE
            } else if (byte === C1_LEAD) {
              held[0] = byte
              heldLen = 1
              state = DROP_C1
            } else {
              outPos += 1
            }
            index += 1
            break
          case DROP_ESCAPE:
            if (byte === ST_FINAL) {
              outPos += 2
              heldLen = 0
              state = GROUND
              index += 1
            } else if (byte === ESC) {
              // The first ESC only ended the string (tmux doubles ESC inside its passthrough); the
              // second may begin a new sequence.
              outPos += 1
              held[0] = ESC
              heldLen = 1
              state = ESCAPE
              index += 1
            } else {
              // ESC ends the string and begins a new sequence.
              state = ESCAPE
            }
            break
          case DROP_C1:
            if (byte === C1_ST) {
              outPos += 2
              heldLen = 0
              state = GROUND
              index += 1
            } else if (byte >= 0x80 && byte <= 0x9f) {
              // Any other C1 control ends the string too, and may begin a new one.
              state = C1_START
            } else {
              // A character in U+00A0 to U+00BF: part of the dropped string.
              outPos += 2
              heldLen = 0
              state = DROP
              index += 1
            }
            break
        }
      }
      return outPos === out.length ? out : out.subarray(0, outPos)
    },
    flush() {
      const out = new Uint8Array(heldLen)
      heldLen = 0
      state = GROUND
      return out
    },
  }
}

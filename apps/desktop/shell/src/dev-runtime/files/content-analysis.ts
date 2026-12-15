/**
 * EOL and encoding facts for one byte window, in a single pass that allocates
 * nothing per byte (the read window is 256 KiB, on the host's main thread). A
 * NUL byte makes the window binary. UTF-8 follows the rules of a fatal
 * `TextDecoder('utf-8')`: no overlong forms, no surrogates, nothing past
 * U+10FFFF, no sequence cut off at the end. A byte-order mark is a complete
 * valid sequence, so it never needs to be sliced off first.
 */
export function analyzeBytes(bytes: Uint8Array): {
  encoding: 'utf8' | 'binary'
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
} {
  let lf = 0
  let crlf = 0
  let utf8 = true
  // Continuation bytes the open multi-byte sequence still needs, and the range its next byte must fall in.
  let owed = 0
  let low = 0x80
  let high = 0xbf
  let previous = -1
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] as number
    if (byte === 0) return { encoding: 'binary', eol: 'none' }
    if (byte === 0x0a) {
      if (previous === 0x0d) crlf += 1
      else lf += 1
    }
    previous = byte
    if (!utf8) continue
    if (owed > 0) {
      if (byte < low || byte > high) utf8 = false
      else {
        owed -= 1
        low = 0x80
        high = 0xbf
      }
      continue
    }
    if (byte < 0x80) continue
    if (byte >= 0xc2 && byte <= 0xdf) owed = 1
    else if (byte >= 0xe0 && byte <= 0xef) {
      owed = 2
      if (byte === 0xe0) low = 0xa0
      else if (byte === 0xed) high = 0x9f
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      owed = 3
      if (byte === 0xf0) low = 0x90
      else if (byte === 0xf4) high = 0x8f
    } else utf8 = false
  }
  if (owed > 0) utf8 = false
  const eol = lf + crlf === 0 ? 'none' : lf > 0 && crlf > 0 ? 'mixed' : crlf > 0 ? 'crlf' : 'lf'
  return { encoding: utf8 ? 'utf8' : 'binary', eol }
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
}

/** Explicit-policy EOL normalization. The BOM and the body are treated
 *  separately so a normalized write can never silently move the BOM; mixed
 *  files are only ever rewritten when the caller explicitly chose a policy. */
export function applyEolPolicy(bytes: Uint8Array, policy: 'preserve' | 'lf' | 'crlf'): Uint8Array {
  if (policy === 'preserve') return bytes
  const bomPrefix = hasUtf8Bom(bytes) ? bytes.slice(0, 3) : undefined
  const body = bomPrefix ? bytes.slice(3) : bytes
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  const normalized = policy === 'lf' ? text.replace(/\r\n/g, '\n') : text.replace(/\r?\n/g, '\r\n')
  const encoded = new TextEncoder().encode(normalized)
  if (!bomPrefix) return encoded
  const merged = new Uint8Array(bomPrefix.length + encoded.length)
  merged.set(bomPrefix, 0)
  merged.set(encoded, bomPrefix.length)
  return merged
}

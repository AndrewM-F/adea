/*
 * Editor document model (#399): byte-faithful round-tripping for the text
 * the editor touches. The provider preserves BOM, per-line mixed EOL, and the
 * final newline on disk; the editor keeps an exact EOL ledger so a save can
 * reproduce the file it loaded instead of normalizing to a majority style.
 * Also derives the compare-and-swap identity facts a save must pin.
 */
import type { FileReadResult } from '@adea-ai/types/dev-runtime'

import { changedMiddle } from './git-gutter'

type LineEnding = 'lf' | 'crlf'

export type EditorDocument = Readonly<{
  /** The text handed to CodeMirror: no BOM, every CRLF and LF break as LF. */
  text: string
  /** Per-break ledger: eols[i] is the ending that followed line i. */
  eols: readonly LineEnding[]
  /** Whether the file's final byte was a newline. */
  endsWithNewline: boolean
  hadBom: boolean
}>

/** Decode a UTF-8 read result into an editor document. Binary reads are
 *  refused (the pane shows read-only metadata instead). */
export function documentFromRead(read: FileReadResult): EditorDocument {
  const bytes = read.bytes
  const hadBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const body = hadBom ? bytes.subarray(3) : bytes
  // A second byte-order mark is content; without `ignoreBOM` the decoder would drop it.
  let text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(body)
  // Pure LF text needs no per-line split and rebuild: the text is the decoded
  // string minus the final break, and every break in it is an LF. Skipping the
  // split/join avoids copying every line and the whole file just to reconstruct it.
  if (text.indexOf('\r') === -1) {
    const endsWithNewline = text.endsWith('\n')
    let breaks = 0
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) breaks += 1
    const eols: LineEnding[] = Array.from({ length: breaks }, () => 'lf' as const)
    if (endsWithNewline) text = text.slice(0, -1)
    return {
      text,
      eols,
      endsWithNewline,
      hadBom,
    }
  }
  const eols: LineEnding[] = []
  let endsWithNewline = false
  // Split on LF; a CR right before it makes that break a CRLF. A CR anywhere
  // else (a final line ending in CR, a bare CR inside a line) is content.
  const segments = text.split('\n')
  endsWithNewline = segments.length > 1 && segments[segments.length - 1] === ''
  if (endsWithNewline) segments.pop()
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!
    const isLast = index === segments.length - 1
    if (segment.endsWith('\r') && (!isLast || endsWithNewline)) {
      eols.push('crlf')
      // The \r belongs to the break, not the line content.
      segments[index] = segment.slice(0, -1)
    } else if (!isLast) {
      eols.push('lf')
    } else if (endsWithNewline) {
      // The trailing empty segment was popped; the (now) last line still had
      // a break before the end of file.
      eols.push('lf')
    }
    // A final line without a trailing break records no ending, so the join
    // can reproduce the exact bytes.
  }
  text = segments.join('\n')
  return {
    text,
    eols,
    endsWithNewline,
    hadBom,
  }
}

/** Serialize an edited document back to bytes: line content from the editor,
 *  endings and the final newline from the ledger, BOM reattached. */
export function documentToBytes(
  document: EditorDocument,
  editedText: string,
  eolPolicy: 'preserve' | 'lf' | 'crlf'
): Uint8Array {
  const lines = editedText.length === 0 ? [''] : editedText.split('\n')
  const body =
    eolPolicy === 'preserve'
      ? joinWithLedger(lines, document)
      : eolPolicy === 'lf'
        ? `${lines.join('\n')}${document.endsWithNewline ? '\n' : ''}`
        : `${lines.join('\r\n')}${document.endsWithNewline ? '\r\n' : ''}`
  const prefix = document.hadBom ? '\uFEFF' : ''
  return new TextEncoder().encode(`${prefix}${body}`)
}

/** The ending each line of `lines` gets. A line that was in the file keeps the ending it had there,
 *  wherever it moved; an edited line keeps its own, and a new one takes the ending of the line above
 *  it. A file with one kind of ending keeps that kind. */
function endingsFor(document: EditorDocument, lines: readonly string[]): readonly LineEnding[] {
  const { eols } = document
  const first = eols[0] ?? 'lf'
  if (eols.every((eol) => eol === first)) return lines.map(() => first)
  const { start, script } = changedMiddle(document.text.split('\n'), lines)
  const endings: LineEnding[] = []
  const add = (ending: LineEnding | undefined) =>
    endings.push(ending ?? endings[endings.length - 1] ?? first)
  let from = 0
  while (from < start) add(eols[from++])
  // The endings of the lines one change removed, handed to the lines that replace them.
  let removed: (LineEnding | undefined)[] = []
  let added = 0
  const settle = () => {
    for (let at = 0; at < added; at++) add(removed[at] ?? removed[removed.length - 1])
    removed = []
    added = 0
  }
  for (const step of script) {
    if (step === '-') removed.push(eols[from++])
    else if (step === '+') added += 1
    else {
      settle()
      add(eols[from++])
    }
  }
  settle()
  while (endings.length < lines.length) add(eols[from++])
  return endings
}

function joinWithLedger(lines: readonly string[], document: EditorDocument): string {
  const endings = endingsFor(document, lines)
  let out = ''
  for (const [index, line] of lines.entries()) {
    out += line
    if (index < lines.length - 1 || document.endsWithNewline)
      out += endings[index] === 'crlf' ? '\r\n' : '\n'
  }
  return out
}

/** Whether the read window is the whole file and text-safe for editing. */
export function editingReadiness(read: FileReadResult): {
  editable: boolean
  reason?: string
} {
  if (read.encoding === 'binary') {
    return { editable: false, reason: 'binary or non-UTF-8 content opens read-only' }
  }
  if (!read.eof) {
    return {
      editable: false,
      reason: 'file is larger than the control-path read window; preview is read-only',
    }
  }
  return { editable: true }
}

/** The digest a bulk write grant declares (#399 residue): hex-encoded
 *  SHA-256 over the exact bytes about to be streamed. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const view = new Uint8Array(bytes.byteLength)
  view.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', view)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Builds the same read shape the control path returns, from bytes the
 *  bulk stream delivered (#399 residue): the whole file (eof), with the
 *  provider's eol/encoding analysis mirrored client-side. */
export function readResultFromBytes(
  bytes: Uint8Array,
  header: { entry: FileReadResult['entry']; offset?: string }
): FileReadResult {
  const hadBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const body = hadBom ? bytes.subarray(3) : bytes
  const hasNul = body.indexOf(0) !== -1
  let encoding: 'utf8' | 'binary' = hasNul ? 'binary' : 'utf8'
  if (encoding === 'utf8') {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch {
      encoding = 'binary'
    }
  }
  let lf = 0
  let crlf = 0
  // Native byte scans instead of a per-byte iterator: an iterator allocates a
  // two-element array for every byte of a multi-megabyte file.
  const from = hadBom ? 3 : 0
  for (let at = bytes.indexOf(0x0a, from); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
    if (at > 0 && bytes[at - 1] === 0x0d) crlf += 1
    else lf += 1
  }
  const eol = lf + crlf === 0 ? 'none' : lf > 0 && crlf > 0 ? 'mixed' : crlf > 0 ? 'crlf' : 'lf'
  return {
    entry: header.entry,
    offset: header.offset ?? '0',
    bytes,
    eof: true,
    eol,
    encoding,
  }
}

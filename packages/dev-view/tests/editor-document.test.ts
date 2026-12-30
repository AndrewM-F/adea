/*
 * Editor document round-trip tests (#399): per-line mixed EOL, BOM, and
 * final-newline preservation — a save reproduces the loaded bytes instead of
 * normalizing to a majority style.
 */
import { describe, expect, spyOn, test } from 'bun:test'

import {
  documentFromRead,
  documentToBytes,
  editingReadiness,
  type EditorDocument,
} from '../src/editor/editor-document'

function readOf(bytes: Uint8Array, eof = true) {
  return {
    entry: {
      path: { worktreeId: 'wt', rootIdentity: { mtimeNs: '1', size: '1' }, relativePath: 'f.txt' },
      identity: { mtimeNs: '1', size: String(bytes.length) },
      kind: 'file' as const,
      size: String(bytes.length),
      observedAt: '2026-01-01T00:00:00.000Z',
    },
    offset: '0',
    bytes,
    eof,
    eol: 'mixed' as const,
    encoding: 'utf8' as const,
  }
}

const encoder = new TextEncoder()

/** The bytes a save writes for `source` once its text is `edited`, as a string. */
const saved = (source: string, edited: string) =>
  new TextDecoder().decode(
    documentToBytes(documentFromRead(readOf(encoder.encode(source))), edited, 'preserve')
  )

describe('editor document', () => {
  test('round-trips pure LF files byte for byte', () => {
    const bytes = encoder.encode('a\nb\nc\n')
    const document = documentFromRead(readOf(bytes))
    expect(document.endsWithNewline).toBe(true)
    expect(documentToBytes(document, 'a\nb\nc', 'preserve')).toEqual(bytes)
  })

  test('round-trips pure CRLF files byte for byte', () => {
    const bytes = encoder.encode('a\r\nb\r\n')
    const document = documentFromRead(readOf(bytes))
    expect(document.eols.every((eol) => eol === 'crlf')).toBe(true)
    expect(documentToBytes(document, 'a\nb', 'preserve')).toEqual(bytes)
  })

  test('round-trips mixed-EOL files byte for byte (no majority normalization)', () => {
    const bytes = encoder.encode('lf\n crlf\r\nlf again\nlast no newline')
    const document = documentFromRead(readOf(bytes))
    expect(document.endsWithNewline).toBe(false)
    expect(document.eols).toEqual(['lf', 'crlf', 'lf'])
    expect(
      documentToBytes(
        document,
        'lf\n crlf\r\nlf again\nlast no newline'.replace(/\r\n/g, '\n'),
        'preserve'
      )
    ).toEqual(bytes)
  })

  test('preserves the BOM and the absence of a final newline', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('héllo\nworld')])
    const document = documentFromRead(readOf(bytes))
    expect(document.hadBom).toBe(true)
    expect(document.endsWithNewline).toBe(false)
    expect(documentToBytes(document, 'héllo\nworld', 'preserve')).toEqual(bytes)
  })

  test('explicit policies normalize every break while keeping BOM and final newline', () => {
    const bytes = encoder.encode('a\r\nb\n')
    const document = documentFromRead(readOf(bytes))
    expect(documentToBytes(document, 'a\nb', 'lf')).toEqual(encoder.encode('a\nb\n'))
    expect(documentToBytes(document, 'a\nb', 'crlf')).toEqual(encoder.encode('a\r\nb\r\n'))
    void bytes
  })

  test('readiness refuses binary and partial reads', () => {
    expect(editingReadiness(readOf(encoder.encode('text')))).toEqual({ editable: true })
    expect(
      editingReadiness({
        ...readOf(new Uint8Array([1, 0, 2]), false),
        encoding: 'binary' as const,
      }).editable
    ).toBe(false)
    expect(editingReadiness(readOf(encoder.encode('big file'), false)).editable).toBe(false)
  })

  test('a carriage return that ends no line is content, kept byte for byte', () => {
    for (const source of ['a\r', 'a\r\nb\r', '\r', 'one\rtwo\r\n', '\r\n\r']) {
      const bytes = encoder.encode(source)
      const document = documentFromRead(readOf(bytes))
      expect(documentToBytes(document, document.text, 'preserve')).toEqual(bytes)
    }
    expect(documentFromRead(readOf(encoder.encode('a\r'))).text).toBe('a\r')
  })

  test('documents expose the EOL ledger for the conflict path', () => {
    const document: EditorDocument = documentFromRead(readOf(encoder.encode('x\r\n')))
    expect(document.eols).toEqual(['crlf'])
    expect(document.text).toBe('x')
  })

  test('lines added to a CRLF file end in CRLF', () => {
    expect(saved('a\r\nb\r\n', 'a\nb\nc')).toBe('a\r\nb\r\nc\r\n')
    expect(saved('a\r\nb', 'a\nb\nc')).toBe('a\r\nb\r\nc')
    expect(saved('a\r\nb\r\n', 'a\nb\n')).toBe('a\r\nb\r\n\r\n')
  })

  test('a second byte-order mark is content and survives a save', () => {
    const source = encoder.encode('\uFEFF\uFEFFa\n')
    const document = documentFromRead(readOf(source))
    expect(documentToBytes(document, document.text, 'preserve')).toEqual(source)
  })

  test('removing lines from a file with no final newline does not add one', () => {
    expect(saved('a\nb', 'a')).toBe('a')
    expect(saved('a\r\nb\r\nc', 'a\nb')).toBe('a\r\nb')
    expect(saved('a\nb', '')).toBe('')
  })

  test('in a mixed file every untouched line keeps its own ending when lines move', () => {
    const source = 'one\ntwo\r\nthree\nfour\r\n'
    expect(saved(source, 'zero\none\ntwo\nthree\nfour')).toBe(`zero\n${source}`)
    expect(saved(source, 'two\nthree\nfour')).toBe('two\r\nthree\nfour\r\n')
    expect(saved(source, 'one\nTWO\nthree\nfour')).toBe('one\nTWO\r\nthree\nfour\r\n')
    expect(saved(source, 'one\ntw\no\nthree\nfour')).toBe('one\ntw\r\no\r\nthree\nfour\r\n')
    expect(saved(source, 'one\nthree\nfive\nfour')).toBe('one\nthree\nfive\nfour\r\n')
  })

  test('LF-only documents drop the final break and keep one LF per break', () => {
    const cases: readonly (readonly [string, string, number, boolean])[] = [
      ['', '', 0, false],
      ['\n', '', 1, true],
      ['a\nb', 'a\nb', 1, false],
      ['a\nb\n', 'a\nb', 2, true],
      ['a\n\n', 'a\n', 2, true],
    ]
    for (const [source, text, breaks, endsWithNewline] of cases) {
      const document = documentFromRead(readOf(encoder.encode(source)))
      expect(document.text).toBe(text)
      expect(document.eols).toEqual(Array.from({ length: breaks }, () => 'lf'))
      expect(document.endsWithNewline).toBe(endsWithNewline)
      expect(document.hadBom).toBe(false)
    }
  })

  test('large LF documents avoid per-line split/join and BOM copies', () => {
    const line = 'export const value = 1234567890\n'
    const count = 40_000
    const body = encoder.encode(line.repeat(count))
    const bytes = new Uint8Array(3 + body.byteLength)
    bytes.set([0xef, 0xbb, 0xbf])
    bytes.set(body, 3)
    const splitSpy = spyOn(String.prototype, 'split')
    const joinSpy = spyOn(Array.prototype, 'join')
    const sliceSpy = spyOn(Uint8Array.prototype, 'slice')
    let document: EditorDocument
    let splitCalls = 0
    let joinCalls = 0
    let sliceCalls = 0
    try {
      document = documentFromRead(readOf(bytes))
      splitCalls = splitSpy.mock.calls.length
      joinCalls = joinSpy.mock.calls.length
      sliceCalls = sliceSpy.mock.calls.length
    } finally {
      splitSpy.mockRestore()
      joinSpy.mockRestore()
      sliceSpy.mockRestore()
    }
    expect(splitCalls).toBe(0)
    expect(joinCalls).toBe(0)
    expect(sliceCalls).toBe(0)
    expect(document!.hadBom).toBe(true)
    expect(document!.endsWithNewline).toBe(true)
    expect(document!.text).toBe(line.repeat(count).slice(0, -1))
    expect(document!.eols).toHaveLength(count)
    expect(document!.eols[0]).toBe('lf')
    expect(document!.eols[count - 1]).toBe('lf')
  })
})

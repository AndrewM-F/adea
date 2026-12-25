// Adding and removing lines keeps the file's own line endings: an edit must not leave a CRLF file
// with one LF line, or give a file a final newline it never had.
import { expect, test } from 'bun:test'
import type { FileReadResult } from '@adea-ai/types/dev-runtime'

import { documentFromRead, documentToBytes } from '../src/editor/editor-document'

function edit(disk: string, change: (text: string) => string): string {
  const read = {
    entry: {},
    offset: '0',
    bytes: new TextEncoder().encode(disk),
    eof: true,
    eol: 'none',
    encoding: 'utf8',
  } as unknown as FileReadResult
  const document = documentFromRead(read)
  return new TextDecoder().decode(documentToBytes(document, change(document.text), 'preserve'))
}

test('lines added to a CRLF file end in CRLF', () => {
  expect(edit('a\r\nb\r\n', (text) => `${text}\nc\nd`)).toBe('a\r\nb\r\nc\r\nd\r\n')
  expect(edit('a\r\nb', (text) => `${text}\nc\nd`)).toBe('a\r\nb\r\nc\r\nd')
})

test('removing lines from a file with no final newline adds none', () => {
  expect(edit('a\nb\nc', () => 'a\nb')).toBe('a\nb')
  expect(edit('a\r\nb\r\nc', () => 'a')).toBe('a')
})

test('a final newline is added when it is typed, and kept when the text is emptied', () => {
  expect(edit('a\nb', (text) => `${text}\n`)).toBe('a\nb\n')
  expect(edit('a\n', () => '')).toBe('\n')
  expect(edit('', () => 'a\nb')).toBe('a\nb')
})

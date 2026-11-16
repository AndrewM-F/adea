/*
 * Editor leaf previews and CodeMirror extras: which files preview, the CSV/TSV reader, indent
 * detection and indentation folding.
 */
import { describe, expect, test } from 'bun:test'
import { Text } from '@codemirror/state'

import {
  isMediaPreview,
  parseDelimited,
  previewKindFor,
  previewMimeType,
} from '../src/editor/file-preview'
import { detectIndentUnit, indentFoldRange } from '../src/editor/editor-mirror'

describe('previewKindFor', () => {
  test('names the preview by extension, case-insensitively', () => {
    expect(previewKindFor('assets/logo.PNG')).toBe('image')
    expect(previewKindFor('docs/spec.pdf')).toBe('pdf')
    expect(previewKindFor('icon.svg')).toBe('svg')
    expect(previewKindFor('README.md')).toBe('markdown')
    expect(previewKindFor('data/rows.tsv')).toBe('table')
    expect(previewKindFor('src/app.ts')).toBeUndefined()
    expect(previewKindFor('.png')).toBeUndefined()
  })

  test('only images and PDFs are media', () => {
    expect(isMediaPreview('image')).toBe(true)
    expect(isMediaPreview('pdf')).toBe(true)
    expect(isMediaPreview('svg')).toBe(false)
    expect(isMediaPreview(undefined)).toBe(false)
    expect(previewMimeType('a.jpg')).toBe('image/jpeg')
    expect(previewMimeType('a.svg')).toBe('image/svg+xml')
  })
})

describe('parseDelimited', () => {
  test('reads quoted fields with commas, doubled quotes and newlines', () => {
    const text = 'name,note\r\n"Ada, L.","said ""hi"""\n"two\nlines",x\n\n'
    expect(parseDelimited(text, 'a.csv')).toEqual({
      rows: [
        ['name', 'note'],
        ['Ada, L.', 'said "hi"'],
        ['two\nlines', 'x'],
      ],
      truncated: false,
    })
  })

  test('splits TSV on tabs and stops at the row cap', () => {
    expect(parseDelimited('a\tb\nc\td', 'x.tsv').rows).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ])
    const many = Array.from({ length: 10 }, (_, index) => `${index}`).join('\n')
    expect(parseDelimited(many, 'x.csv', 3)).toEqual({
      rows: [['0'], ['1'], ['2']],
      truncated: true,
    })
  })
})

describe('detectIndentUnit', () => {
  test('finds tabs, two and four spaces, and nothing', () => {
    expect(detectIndentUnit('a\n\tb\n\t\tc\n')).toBe('\t')
    expect(detectIndentUnit('a {\n  b {\n    c\n  }\n}\n')).toBe('  ')
    expect(detectIndentUnit('def f():\n    if x:\n        y\n    z\n')).toBe('    ')
    expect(detectIndentUnit('flat\ntext\n')).toBeUndefined()
  })
})

describe('indentFoldRange', () => {
  test('folds the deeper lines after a line, keeping trailing blank lines out', () => {
    const doc = Text.of(['a:', '  b', '', '  c', '', 'd'])
    expect(indentFoldRange(doc, doc.line(1).from)).toEqual({
      from: doc.line(1).to,
      to: doc.line(4).to,
    })
    expect(indentFoldRange(doc, doc.line(2).from)).toBeNull()
    expect(indentFoldRange(doc, doc.line(6).from)).toBeNull()
  })
})

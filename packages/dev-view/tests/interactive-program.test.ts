import { describe, expect, test } from 'bun:test'
import { programReadsKeys } from '../src/terminal/interactive-program'

const plain = {
  applicationCursorKeysMode: false,
  bracketedPasteMode: false,
  mouseTrackingMode: 'none',
  sendFocusMode: false,
} as const

describe('programReadsKeys', () => {
  test('a program that turns on none of the key modes reads lines, not keys', () => {
    expect(programReadsKeys(plain)).toBe(false)
  })

  test('any TUI key mode marks the program as reading keys itself', () => {
    expect(programReadsKeys({ ...plain, bracketedPasteMode: true })).toBe(true)
    expect(programReadsKeys({ ...plain, sendFocusMode: true })).toBe(true)
    expect(programReadsKeys({ ...plain, applicationCursorKeysMode: true })).toBe(true)
    expect(programReadsKeys({ ...plain, mouseTrackingMode: 'any' })).toBe(true)
  })
})

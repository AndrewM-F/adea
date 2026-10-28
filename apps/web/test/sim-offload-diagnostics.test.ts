import { expect, test } from 'bun:test'
import {
  diagnosticEntries,
  DIAGNOSTIC_ENTRY_LIMIT,
  scrubDiagnostic,
} from './sim-offload-browser/diagnostics'

test('bounds diagnostic entries and redacts URLs and long tokens', () => {
  expect(diagnosticEntries(Array.from({ length: 40 }, (_, index) => index))).toEqual(
    Array.from({ length: DIAGNOSTIC_ENTRY_LIMIT }, (_, index) => index)
  )
  expect(
    scrubDiagnostic('failed https://example.test/private#credential abcdefghijklmnopqrstuvwxyz')
  ).toBe('failed [url] [redacted]')
  expect(scrubDiagnostic('x '.repeat(200))).toHaveLength(300)
})

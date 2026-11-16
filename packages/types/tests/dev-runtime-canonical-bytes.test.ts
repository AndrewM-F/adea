// A signed command carries its byte body as hex. A 256 KiB write body (the registry's largest)
// must encode exactly as before, and quickly enough that signing it does not stall the shell.
import { expect, test } from 'bun:test'

import { canonicalDevCommandJson } from '../src/dev-runtime'
import { cpuBoundMs } from './support/cpu-time'

const bytes = new Uint8Array(256 * 1024).map((_, index) => (index * 31) & 255)

test('a byte body encodes as u8: plus two lowercase hex digits per byte', () => {
  expect(canonicalDevCommandJson(new Uint8Array([0, 1, 15, 16, 171, 255]))).toBe(
    '"u8:00010f10abff"'
  )
  expect(canonicalDevCommandJson({ data: new Uint8Array(0) })).toBe('{"data":"u8:"}')
  const encoded = JSON.parse(canonicalDevCommandJson(bytes)) as string
  expect(encoded.length).toBe(3 + bytes.length * 2)
  expect(encoded.slice(0, 11)).toBe('u8:001f3e5d')
})

test('a 256 KiB byte body encodes in well under 20 ms', () => {
  for (let warm = 0; warm < 2; warm += 1) canonicalDevCommandJson(bytes)
  // The cost of the encoding itself. Wall time read 24 ms on a busy two-CPU test slot (adea
  // pipeline 3073366676) with the encoder unchanged.
  const times: number[] = []
  for (let run = 0; run < 5; run += 1) times.push(cpuBoundMs(() => canonicalDevCommandJson(bytes)))
  expect(times.toSorted((left, right) => left - right)[2]!).toBeLessThan(20)
})

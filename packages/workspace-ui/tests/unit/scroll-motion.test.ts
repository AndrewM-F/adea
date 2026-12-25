// Reduced motion: a smooth scroll asked for in code ignores the sheet's `scroll-behavior: auto`, so
// jumps to a message and to the latest reply still slid for people who had motion turned off.
import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'

import { scrollMotion } from '../../src/scroll-motion'

const real = globalThis.matchMedia
afterEach(() => {
  globalThis.matchMedia = real
})

const reduced = (matches: boolean) => {
  globalThis.matchMedia = ((query: string) => ({
    matches: matches && query === '(prefers-reduced-motion: reduce)',
  })) as unknown as typeof matchMedia
}

test('a jump is instant with reduced motion and smooth without it', () => {
  reduced(true)
  expect(scrollMotion()).toBe('auto')
  reduced(false)
  expect(scrollMotion()).toBe('smooth')
})

test('no view passes smooth to a scroll without asking', async () => {
  const src = join(import.meta.dir, '../../src')
  const always: string[] = []
  for await (const file of new Bun.Glob('**/*.{ts,tsx}').scan(src))
    if (/behavior:\s*['"]smooth['"]/.test(await Bun.file(join(src, file)).text())) always.push(file)
  expect(always).toEqual([])
})

// adea#373: Solid's development build halts its whole reactive system when onCleanup runs inside
// onSettled or createTrackedEffect; those take their cleanup as the callback's return value. The
// package tests run Solid's production build, which does not check this, so this guard reads the
// app packages' sources for the pattern instead.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// This is a repository-wide source contract, run in the uncached root check lane.
const packagesRoot = join(import.meta.dir, '../../packages')

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : []
  })

/** The text of each `onSettled(...)` / `createTrackedEffect(...)` call whose body calls onCleanup. */
function cleanupInSettledScope(source: string): string[] {
  const found: string[] = []
  for (const match of source.matchAll(/\b(onSettled|createTrackedEffect)\(/g)) {
    let index = (match.index ?? 0) + match[0].length
    let depth = 1
    while (index < source.length && depth > 0) {
      const char = source[index]
      if (char === '(') depth += 1
      else if (char === ')') depth -= 1
      index += 1
    }
    const body = source.slice((match.index ?? 0) + match[0].length, index)
    if (/\bonCleanup\(/.test(body)) found.push(`${match[1]}(${body}`)
  }
  return found
}

describe('cleanup inside onSettled (adea#373)', () => {
  test('the detector finds onCleanup inside onSettled and accepts a returned cleanup', () => {
    expect(
      cleanupInSettledScope(
        'onSettled(() => {\n  const t = setInterval(f, 1)\n  onCleanup(() => clearInterval(t))\n})'
      )
    ).toHaveLength(1)
    expect(
      cleanupInSettledScope(
        'onCleanup(() => done())\nonSettled(() => {\n  const t = setInterval(f, 1)\n  return () => clearInterval(t)\n})'
      )
    ).toEqual([])
  })

  test('no app package registers onCleanup inside onSettled or createTrackedEffect', () => {
    const offenders = readdirSync(packagesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const src = join(packagesRoot, entry.name, 'src')
        try {
          return sourceFiles(src)
        } catch {
          return []
        }
      })
      .filter((file) => cleanupInSettledScope(readFileSync(file, 'utf8')).length > 0)
      .map((file) => file.slice(packagesRoot.length + 1))
    expect(offenders).toEqual([])
  })
})

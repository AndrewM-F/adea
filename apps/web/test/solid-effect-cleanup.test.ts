// A Solid effect's return value is the next run's `previous` value, not a
// cleanup: `createEffect(() => { …; return () => dispose() })` never disposes.
// Cleanups belong in `onCleanup` (see desktop-workspace-entry.tsx's startup).
import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

const sourceRoot = new URL('../src/', import.meta.url).pathname

async function sources(directory: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await sources(path)))
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.gen.ts')) found.push(path)
  }
  return found
}

/** Index of the brace closing the block that opens at `open`, skipping strings and comments. */
function blockEnd(code: string, open: number): number {
  let depth = 0
  for (let index = open; index < code.length; index += 1) {
    const char = code[index]
    if (char === '/' && code[index + 1] === '/') index = code.indexOf('\n', index)
    else if (char === '/' && code[index + 1] === '*') index = code.indexOf('*/', index) + 1
    else if (char === "'" || char === '"' || char === '`') {
      for (index += 1; index < code.length && code[index] !== char; index += 1)
        if (code[index] === '\\') index += 1
    } else if (char === '{') depth += 1
    else if (char === '}' && --depth === 0) return index
    if (index < 0) return code.length
  }
  return code.length
}

/**
 * `createEffect` / `createRenderEffect` callbacks whose own block (not a nested
 * block or function) returns a function.
 */
export function effectCleanupReturns(file: string, code: string): string[] {
  const offenders: string[] = []
  for (const match of code.matchAll(/\bcreate(?:Render)?Effect\(\s*(?:\([^)]*\)|\w+)\s*=>\s*\{/g)) {
    const open = match.index + match[0].length - 1
    const close = blockEnd(code, open)
    let depth = 0
    for (let index = open + 1; index < close; index += 1) {
      const char = code[index]
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      else if (
        depth === 0 &&
        /^return\s+(?:\([^)]*\)\s*=>|\w+\s*=>|function\b)/.test(code.slice(index, index + 80)) &&
        !/\w/.test(code[index - 1] ?? '')
      ) {
        offenders.push(`${file}:${code.slice(0, match.index).split('\n').length}`)
        break
      }
    }
  }
  return offenders
}

test('detects an effect that returns its cleanup', () => {
  expect(
    effectCleanupReturns(
      'fixture.tsx',
      'createEffect(() => { const off = listen(); return () => off() })'
    )
  ).toEqual(['fixture.tsx:1'])
  expect(
    effectCleanupReturns(
      'fixture.tsx',
      'createEffect(() => { onCleanup(() => off()); const run = () => { return () => 1 } })'
    )
  ).toEqual([])
})

test('no web effect returns a cleanup function', async () => {
  const offenders: string[] = []
  for (const path of await sources(sourceRoot)) {
    offenders.push(
      ...effectCleanupReturns(relative(sourceRoot, path), await readFile(path, 'utf8'))
    )
  }
  expect(offenders).toEqual([])
})

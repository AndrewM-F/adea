/*
 * The product's name in text people read is ADEA. Parses the app's source, so comments and
 * identifiers never count, and leaves alone the names that really are spelled Adea: files and
 * folders (`~/Adea/Projects`), request headers (`X-Adea-Client`) and the Adea (Dev) app.
 */
import { parse } from '@babel/parser'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..', '..')
const sources = ['apps/web/src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'].flatMap((glob) => [
  ...new Bun.Glob(glob).scanSync({ cwd: root }),
])
const MISSPELLED = /(?<![-/])\bAdea\b(?![-/]| \(Dev\))/g
const TEXT = new Set(['StringLiteral', 'JSXText', 'TemplateElement'])

function misspelledIn(path: string, text: string): string[] {
  const found: string[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (typeof node !== 'object' || node === null) return
    const { type, start, end } = node as { type?: string; start?: number; end?: number }
    if (type !== undefined && TEXT.has(type)) {
      for (const match of text.slice(start, end).matchAll(MISSPELLED))
        found.push(`${path}:${text.slice(0, start! + match.index).split('\n').length}`)
      return
    }
    for (const [key, value] of Object.entries(node))
      if (!key.endsWith('omments') && key !== 'loc') visit(value)
  }
  visit(
    parse(text, {
      sourceType: 'module',
      plugins: path.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'],
    }).program
  )
  return found
}

test('text people read says ADEA', () => {
  const found = sources.flatMap((path) => {
    const text = readFileSync(join(root, path), 'utf8')
    // Parsing is slow, so only a file with the name on a line that is not a comment is parsed.
    const candidate = text
      .split('\n')
      .some((line) => line.search(MISSPELLED) >= 0 && !/^\s*(\/\/|\/?\*|\{\/\*)/.test(line))
    return candidate ? misspelledIn(path, text) : []
  })
  expect(found).toEqual([])
})

test('comments, paths, headers and the Adea (Dev) app keep their spelling', () => {
  const kept = "// Adea\nconst a = ['~/Adea/Projects', 'X-Adea-Client', 'Adea (Dev)', 'Adea-{tag}']"
  expect(misspelledIn('a.ts', kept)).toEqual([])
  expect(misspelledIn('a.tsx', 'const b = <p>\n  Open Adea</p>\nconst c = `Adea ${a}`')).toEqual([
    'a.tsx:2',
    'a.tsx:3',
  ])
})

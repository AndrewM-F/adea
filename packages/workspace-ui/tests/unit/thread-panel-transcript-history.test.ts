import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

/**
 * The thread panel carries its own copies of the transcript history helpers, so the lazily loaded
 * panel does not share ./transcript-history with the conversation and split it into a chunk of its
 * own. The copies must stay identical to the originals.
 */
const NAMES = [
  'TranscriptHistory',
  'TranscriptPage',
  'SEARCH_HIT_PAGES',
  'sameShownMessage',
  'isUnopened',
  'bodiesOpened',
  'mergeMessages',
  'withTailPage',
  'withoutUnlisted',
  'withOlderPage',
]

function declaration(source: string, name: string): string {
  const start = source.search(new RegExp(`^(?:export )?(?:type|const|function) ${name}\\b`, 'm'))
  if (start < 0) throw new Error(`No declaration of ${name}`)
  const rest = source.slice(start)
  const next = rest.slice(1).search(/\n(?:\/\*\*|\/\/|export |type |const |function )/)
  const text = next < 0 ? rest : rest.slice(0, next + 1)
  return text
    .replace(/^export /, '')
    .replace(/\s+/g, ' ')
    .replace(/,\s*([\s)])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
}

test('the thread panel copies of the transcript history helpers match the originals', () => {
  const original = readFileSync(new URL('../../src/transcript-history.ts', import.meta.url), 'utf8')
  const copies = readFileSync(new URL('../../src/thread-panel.tsx', import.meta.url), 'utf8')
  for (const name of NAMES) {
    expect(declaration(copies, name), name).toBe(declaration(original, name))
  }
})

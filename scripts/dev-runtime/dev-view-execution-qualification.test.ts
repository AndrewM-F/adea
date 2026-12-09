// The Dev view execution qualification record (adea#336,
// docs/evidence/dev-view-execution-qualification.md) stays honest:
//   - every scenario the release gate names has a row, once;
//   - every row has a cell for each of the five platforms;
//   - a cell is a named device run, pending, or unsupported / n/a with a reason, so nothing reads
//     as passing without a run behind it;
//   - every test a row says covers it still exists.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const recordPath = join(root, 'docs', 'evidence', 'dev-view-execution-qualification.md')

const PLATFORMS = [
  'macOS (Apple silicon)',
  'Windows 11',
  'Linux Ubuntu 24.04+',
  'Linux Arch (community sbx)',
  'Remote/headless SSH host',
] as const

const HEADER = ['ID', 'Scenario', ...PLATFORMS]

/** The release gate's scenarios (adea#336, with #337 and #338), by row id. */
const REQUIRED_ROWS = Array.from(
  { length: 36 },
  (_, index) => `Q${String(index + 1).padStart(2, '0')}`
)

const CELL = /^(?:pending device run|device run [a-z0-9][a-z0-9.-]+|(?:unsupported|n\/a): \S.*)$/

type Row = Readonly<{ id: string; scenario: string; cells: readonly string[] }>

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

const source = readFileSync(recordPath, 'utf8')

function section(title: string): string {
  return source.split(`\n## ${title}\n`)[1]?.split('\n## ')[0] ?? ''
}

function matrix(): { header: string[]; rows: Row[] } {
  const lines = section('Matrix')
    .split('\n')
    .filter((line) => line.trim().startsWith('|'))
  const [headerLine, , ...body] = lines
  const header = cellsOf(headerLine ?? '')
  const rows = body.map((line) => {
    const [id = '', scenario = '', ...cells] = cellsOf(line)
    return { id, scenario, cells }
  })
  return { header, rows }
}

/** The "Covered by" list: one `- <id>: \`path\`, ...` line per row. */
function coverage(): Map<string, string[]> {
  const entries = new Map<string, string[]>()
  for (const line of section('Covered by').split('\n')) {
    const match = /^- (Q\d{2}): (.+)$/.exec(line.trim())
    if (!match) continue
    entries.set(
      match[1]!,
      [...match[2]!.matchAll(/`([^`]+)`/g)].map((path) => path[1]!)
    )
  }
  return entries
}

describe('Dev view execution qualification record', () => {
  const { header, rows } = matrix()

  test('the matrix has the scenario and five platform columns', () => {
    expect(header).toEqual(HEADER)
  })

  test('every release-gate scenario has exactly one row', () => {
    const ids = rows.map((row) => row.id)
    expect(ids).toEqual(REQUIRED_ROWS)
    for (const row of rows) expect(row.scenario.length).toBeGreaterThan(0)
  })

  test('each platform cell is a named run, pending, or refused with a reason', () => {
    for (const row of rows) {
      expect(row.cells, row.id).toHaveLength(PLATFORMS.length)
      for (const [index, cell] of row.cells.entries())
        expect(CELL.test(cell), `${row.id} ${PLATFORMS[index]}: ${cell}`).toBe(true)
    }
  })

  test('no cell claims a pass without a run', () => {
    for (const row of rows)
      for (const cell of row.cells) expect(cell, row.id).not.toMatch(/\b(?:pass|passed|ok|done)\b/i)
  })

  test('every row lists the tests that cover it, and each one exists', () => {
    const covered = coverage()
    expect([...covered.keys()]).toEqual(REQUIRED_ROWS)
    for (const row of rows) {
      const paths = covered.get(row.id) ?? []
      expect(paths.length, row.id).toBeGreaterThan(0)
      for (const path of paths) {
        expect(path, row.id).toMatch(/\.(?:test|spec)\.tsx?$/)
        expect(existsSync(join(root, path)), `${row.id}: ${path}`).toBe(true)
      }
    }
  })
})

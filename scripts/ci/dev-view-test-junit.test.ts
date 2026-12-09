import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { junitTarget, mergeReports, run, testCommand } from './dev-view-test-junit.mjs'
import { parseJunit } from '../evidence/evidence-manifest.mjs'

const xml = (file: string, detail = '') => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="1">
  <testsuite file="${file}" tests="1">
    <testcase name="same title" file="${file}">${detail}</testcase>
  </testsuite>
</testsuites>
`
const a = 'tests/dev-first.test.ts'
const b = 'tests/dev-second.test.ts'
const argsFor = (dest: string) => ['--reporter=junit', `--reporter-outfile=${dest}`]

test('uses the unchanged Dev View selection and keeps custom test options', () => {
  const extra = ['--shard=1/2', '--test-name-pattern=menu']
  expect(junitTarget([...argsFor('custom.xml'), ...extra])).toBeUndefined()
  expect(testCommand(extra, undefined)).toEqual([
    'test',
    '--isolate',
    '--timeout=5000',
    '--conditions=browser',
    '--preload',
    '@adea-ai/ui/testing/solid-transform',
    'tests',
    ...extra,
  ])
  expect(testCommand([], '30000')).toContain('--timeout=30000')
  expect(run(extra, (observed) => (observed === extra ? 7 : 9))).toBe(7)
})

test('retains both files, their duplicate titles and the second shard failure', () => {
  const merged = mergeReports([xml(a), xml(b, '<failure message="failed"/>')])
  expect(merged).toContain(`file="${a}"`)
  expect(merged).toContain(`file="${b}"`)
  expect(parseJunit(merged)).toMatchObject({ passCount: 1, failCount: 1 })
  expect(() => mergeReports([xml(a)])).toThrow('Expected both')
  expect(() => mergeReports([xml(a), '<testsuites/>'])).toThrow('Invalid')
})

test('runs both shards and atomically publishes one complete report with the real exit status', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dev-view-tests-'))
  try {
    const dest = join(directory, 'unit-dev-view.xml')
    const seen: string[] = []
    const status = run(argsFor(dest), (args) => {
      const first = args[0] === '--shard=1/2'
      seen.push(args[0])
      expect(existsSync(dest)).toBe(false)
      const report = junitTarget(args.slice(1))!
      writeFileSync(report, first ? xml(a, '<failure message="failed"/>') : xml(b))
      return first ? 23 : 0
    })
    expect(seen).toEqual(['--shard=1/2', '--shard=2/2'])
    expect(status).toBe(23)
    expect(parseJunit(readFileSync(dest, 'utf8'))).toMatchObject({ passCount: 1, failCount: 1 })
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

test('cannot publish a partial or missing shard report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dev-view-tests-'))
  try {
    const dest = join(directory, 'unit-dev-view.xml')
    expect(() =>
      run(argsFor(dest), (args) => {
        if (args[0] === '--shard=1/2') writeFileSync(junitTarget(args.slice(1))!, xml(a))
        return 0
      })
    ).toThrow()
    expect(existsSync(dest)).toBe(false)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

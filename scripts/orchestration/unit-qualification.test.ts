import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { buildTasks } from './orch-graph.ts'
import {
  qualificationSuites,
  repoRelativeJunit,
  runQualificationLane,
} from './unit-qualification.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))

test('the qualification lane covers every suite orch:unit runs, each on its own', () => {
  const suites = qualificationSuites(root)
  const tasks = buildTasks(root, 'unused')
  const expected = (tasks['orch:test'].dependsOn ?? []).filter((name: string) =>
    name.endsWith(':test')
  )
  expect(
    suites
      .filter((suite) => suite.name)
      .map((suite) => suite.name)
      .toSorted()
  ).toEqual(expected.toSorted())
  expect(expected.length).toBeGreaterThan(5)
  // Every suite knows its workspace, so its report paths can be made repo-relative.
  for (const suite of suites) expect(suite.workspace).toMatch(/^(apps|packages)\//)
  expect(suites.map((suite) => suite.report)).toContain('unit-desktop-watcher.xml')
  expect(new Set(suites.map((suite) => suite.report)).size).toBe(suites.length)
  // Whatever orch:unit adds beyond the per-suite tasks is the coverage run, which the lane starts itself.
  expect(tasks['orch:unit'].dependsOn).toEqual(['orch:test', 'orch:coverage'])
})

test('report paths become repo-relative once, and say which workspace a test is in', () => {
  const xml =
    '<testsuite name="tests/a.test.ts" file="tests/a.test.ts">' +
    '<testcase name="t" classname="" file="tests/a.test.ts" line="1" /></testsuite>'
  const once = repoRelativeJunit(xml, 'packages/state')
  expect(once).toBe(
    '<testsuite name="tests/a.test.ts" file="packages/state/tests/a.test.ts">' +
      '<testcase name="t" classname="" file="packages/state/tests/a.test.ts" line="1" /></testsuite>'
  )
  expect(repoRelativeJunit(once, 'packages/state')).toBe(once)
  // The same relative path in two workspaces no longer collides.
  expect(repoRelativeJunit(xml, 'packages/types')).not.toBe(once)
  expect(repoRelativeJunit('<testcase file="/abs/x.ts" /><testcase file="" />', 'apps/web')).toBe(
    '<testcase file="/abs/x.ts" /><testcase file="" />'
  )
  expect(repoRelativeJunit(xml, undefined)).toBe(xml)
})

function lane(
  statusOf: (command: string, args: string[]) => number,
  junitDirectory?: string,
  absent: string[] = []
) {
  const calls: string[][] = []
  const lines: string[] = []
  const written = new Map<string, string>()
  const stored = new Map([
    ['/junit/unit-a.xml', '<testcase file="tests/a.test.ts" />'],
    ['/junit/unit-b.xml', '<testcase file="tests/b.test.ts" />'],
    ['/junit/unit-desktop-watcher.xml', '<testcase file="tests/w.test.ts" />'],
    ['/junit/unit-coverage.xml', '<testcase file="scripts/c.test.ts" />'],
  ])
  for (const path of absent) stored.delete(path)
  const code = runQualificationLane({
    suites: [
      { name: 'orch:a:test', report: 'unit-a.xml', workspace: 'packages/a' },
      { name: 'orch:b:test', report: 'unit-b.xml', workspace: 'packages/b' },
      { name: null, report: 'unit-desktop-watcher.xml', workspace: 'apps/desktop' },
    ],
    run: (command: string, args: string[]) => {
      calls.push([command, ...args])
      return statusOf(command, args)
    },
    junitDirectory,
    files: {
      existsSync: (path: string) => stored.has(path),
      readFileSync: (path: string) => stored.get(path)!,
      writeFileSync: (path: string, text: string) => void written.set(path, text),
    },
    log: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) },
  })
  return { code, calls, lines, written }
}

test('every suite and the coverage run start even when an earlier suite fails', () => {
  const { code, calls, lines } = lane((_command, args) => (args.includes('orch:a:test') ? 1 : 0))
  expect(code).toBe(1)
  expect(calls.map((call) => call.at(-1))).toEqual([
    'orch:a:test',
    'orch:b:test',
    'orch:build',
    'test:coverage',
  ])
  expect(lines).toContain('  FAILED  orch:a:test')
  expect(lines).toContain('  passed  orch:b:test')
  expect(lines).toContain('  passed  test:coverage')
  expect(lines.at(-1)).toBe('1 of 3 unit suites failed.')
})

test('the lane passes only when every suite and the coverage run pass', () => {
  expect(lane(() => 0).code).toBe(0)
  // A coverage run that exits non-zero with no failed test (a coverage threshold) still fails the lane.
  const coverage = lane((command) => (command === 'bun' ? 1 : 0))
  expect(coverage.code).toBe(1)
  expect(coverage.lines).toContain('  FAILED  test:coverage')
  // Without its builds the coverage run is not started, and is reported as failed.
  const build = lane((_command, args) => (args.includes('orch:build') ? 2 : 0))
  expect(build.code).toBe(1)
  expect(build.calls.some((call) => call.includes('test:coverage'))).toBe(false)
  expect(build.lines).toContain('  FAILED  test:coverage')
})

test('with a report folder, reports are rewritten and the coverage run writes its own', () => {
  const { calls, written } = lane(() => 0, '/junit')
  expect(written.get('/junit/unit-a.xml')).toBe('<testcase file="packages/a/tests/a.test.ts" />')
  expect(written.get('/junit/unit-desktop-watcher.xml')).toBe(
    '<testcase file="apps/desktop/tests/w.test.ts" />'
  )
  expect(written.get('/junit/unit-b.xml')).toBe('<testcase file="packages/b/tests/b.test.ts" />')
  expect(calls.at(-1)).toEqual([
    'bun',
    'run',
    'test:coverage',
    '--reporter=junit',
    '--reporter-outfile=/junit/unit-coverage.xml',
  ])
})

test('a suite whose report is missing has failed, whatever its exit status', () => {
  // Every command exits 0. Bun does that too when it cannot write its report.
  expect(lane(() => 0, '/junit').code).toBe(0)
  const suite = lane(() => 0, '/junit', ['/junit/unit-b.xml'])
  expect(suite.code).toBe(1)
  expect(suite.lines).toContain('no report at /junit/unit-b.xml: counted as failed')
  expect(suite.lines).toContain('  FAILED  unit-b.xml (report)')
  expect(suite.written.has('/junit/unit-b.xml')).toBe(false)
  const coverage = lane(() => 0, '/junit', ['/junit/unit-coverage.xml'])
  expect(coverage.code).toBe(1)
  expect(coverage.lines).toContain('  FAILED  test:coverage')
  // Without a report folder nothing is expected, as before.
  expect(lane(() => 0).code).toBe(0)
})

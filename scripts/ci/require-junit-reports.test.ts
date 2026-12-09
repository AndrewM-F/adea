import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { main, missingJunitReports, reportFiles } from './require-junit-reports.mjs'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const script = join(root, 'scripts/ci/require-junit-reports.mjs')
const ci = Bun.YAML.parse(readFileSync(join(root, '.gitlab-ci.yml'), 'utf8')) as Record<
  string,
  { script?: string[] }
>

test('every prefix needs a report, and no report may be empty', () => {
  const files = [
    { name: 'integration-packages-1-of-2.xml', size: 900 },
    { name: 'integration-routes-1-of-2.xml', size: 0 },
    { name: 'notes.txt', size: 10 },
  ]
  expect(missingJunitReports(['integration-packages-'], files)).toEqual([])
  expect(
    missingJunitReports(['integration-packages-', 'integration-routes-', 'e2e-'], files)
  ).toEqual(['integration-routes-1-of-2.xml is empty', 'no e2e-*.xml report was written'])
  // A file of another type does not count as a report.
  expect(missingJunitReports(['notes'], files)).toEqual(['no notes*.xml report was written'])
})

test('the command fails a lane that left no report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'require-junit-'))
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    expect(run(directory, 'e2e-').status).toBe(1)
    expect(run(join(directory, 'absent'), 'e2e-').stderr).toContain(
      'no e2e-*.xml report was written'
    )
    writeFileSync(join(directory, 'e2e-1-of-4.xml'), '<testsuites />')
    const passed = run(directory, 'e2e-')
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain('e2e- present')
    writeFileSync(join(directory, 'e2e-2-of-4.xml'), '')
    expect(run(directory, 'e2e-').stderr).toContain('e2e-2-of-4.xml is empty')
    expect(run(directory).status).toBe(2)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const listed = () => [
  { name: 'e2e-1-of-4.xml', size: 12 },
  { name: 'integration-routes-1-of-2.xml', size: 0 },
]

test("the command names what is missing and returns the job's exit status", () => {
  // In this process, so the coverage run sees the command's own lines.
  const lines: string[] = []
  const log = {
    log: (line: string) => void lines.push(line),
    error: (line: string) => void lines.push(line),
  }
  expect(main(['/reports', 'e2e-'], { files: listed, log })).toBe(0)
  expect(lines).toEqual(['JUnit report check: e2e- present'])
  lines.length = 0
  expect(
    main(['/reports', 'e2e-', 'integration-routes-', 'integration-packages-'], {
      files: listed,
      log,
    })
  ).toBe(1)
  expect(lines).toEqual([
    'JUnit report check: integration-routes-1-of-2.xml is empty',
    'JUnit report check: no integration-packages-*.xml report was written',
  ])
  lines.length = 0
  expect(main(['/reports'], { files: listed, log })).toBe(2)
  expect(main([], { files: listed, log })).toBe(2)
  expect(lines[0]).toStartWith('usage: ')
})

test("a directory is read with each file's size, and a missing one holds nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), 'require-junit-files-'))
  try {
    writeFileSync(join(directory, 'a.xml'), 'abc')
    writeFileSync(join(directory, 'b.xml'), '')
    expect(
      reportFiles(directory).toSorted((left, right) => left.name.localeCompare(right.name))
    ).toEqual([
      { name: 'a.xml', size: 3 },
      { name: 'b.xml', size: 0 },
    ])
    expect(reportFiles(join(directory, 'absent'))).toEqual([])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the integration and E2E jobs check their reports in a qualification run', () => {
  // Only then: outside one, lane selection can leave a lane with nothing to run and so no report.
  const integration = ci['integration']!.script!
  expect(integration.at(-1)).toBe(
    'if [ -n "${SHADOW_EXPECTED_SHA:-}" ]; then bun scripts/ci/require-junit-reports.mjs "$ADEA_JUNIT_DIR" integration-packages- $([ "${CI_NODE_INDEX:-1}" = 1 ] && echo integration-routes-); fi'
  )
  expect(integration.at(-2)).toBe('bun run test:integration')
  const e2e = ci['e2e']!.script!
  expect(e2e.at(-1)).toBe(
    'if [ -n "${SHADOW_EXPECTED_SHA:-}" ]; then bun scripts/ci/require-junit-reports.mjs "$ADEA_JUNIT_DIR" e2e-; fi'
  )
  expect(e2e.at(-2)).toBe('bun run test:e2e')
})

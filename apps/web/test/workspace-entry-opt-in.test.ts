import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('a stored Virtual preference and designer URL opt-ins warm their targets in an isolated worker', () => {
  const repoRoot = resolve(import.meta.dir, '../../..')
  const fixture = './apps/web/test/workspace-entry-opt-in.fixture.ts'
  // Read the outcome from the JUnit report, not the console: Bun's console reporter omits
  // passing test titles in some environments (for example when it detects an AI agent).
  const reports = mkdtempSync(join(tmpdir(), 'adea-workspace-entry-opt-in-'))
  try {
    const junit = join(reports, 'junit.xml')
    const result = spawnSync(
      process.execPath,
      [
        'test',
        '--conditions=browser',
        '--preload',
        '@adea-ai/ui/testing/solid-transform',
        '--reporter=junit',
        `--reporter-outfile=${junit}`,
        fixture,
      ],
      { cwd: repoRoot, encoding: 'utf8' }
    )

    expect(result.status).toBe(0, result.stdout + result.stderr)
    const report = readFileSync(junit, 'utf8')
    expect(report).toMatch(/<testsuites [^>]*tests="1"[^>]*failures="0" skipped="0"/)
    expect(report).toContain(
      '<testcase name="a stored Virtual preference and designer URL opt-ins warm their targets"'
    )
  } finally {
    rmSync(reports, { recursive: true, force: true })
  }
})

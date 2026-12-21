import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertExecutedRouteContract, runRouteContractPilot } from './route-contract-pilot'

const title = 'the selected route answers its client family'
const other = 'an unrelated test'
const report = (...cases: string[]) => `<testsuite>${cases.join('')}</testsuite>`
const passed = (name: string) => `<testcase name="${name}" />`
const skipped = (name: string) => `<testcase name="${name}"><skipped /></testcase>`

test('requires the selected case, while permitting intentionally filtered cases', () => {
  expect(() =>
    assertExecutedRouteContract(report(passed(title), skipped(other)), title)
  ).not.toThrow()
})

test('rejects missing, malformed, all-skipped, or unrelated reports', () => {
  for (const body of [
    '',
    '<testsuite>',
    report(),
    report(skipped(title)),
    report(skipped(title), passed(other)),
    report(passed(title), passed(title)),
    report(`<testcase name="${title}"><failure /></testcase>`),
  ]) {
    expect(() => assertExecutedRouteContract(body, title)).toThrow(
      'Expected one passing JUnit case'
    )
  }
})

test('rejects a passing duplicate when another selected case did not pass', () => {
  const failed = `<testcase name="${title}"><failure /></testcase>`
  for (const unsuccessful of [skipped(title), failed]) {
    expect(() => assertExecutedRouteContract(report(passed(title), unsuccessful), title)).toThrow(
      'Expected one passing JUnit case'
    )
  }
})

const environment = {
  DATABASE_URL: 'postgresql://app@127.0.0.1:5432/adea',
  MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL: 'postgresql://admin@127.0.0.1:5432/postgres',
}
const routeFixtures = [
  [
    'route-contract-agent.xml',
    'apps/web/test/integration/route-family-live.test.ts',
    'members, agent and task detail answer their client families',
  ],
  [
    'route-contract-machines.xml',
    'apps/web/test/integration/runtime-node-connections.test.ts',
    'the live machine list groups active paths and hides forgotten nodes and audit timestamps',
  ],
] as const

test('requires fresh passing reports from both route families in separate Bun processes', () => {
  const reportDir = mkdtempSync(join(tmpdir(), 'route-contract-pilot-'))
  try {
    let calls = 0
    for (const [file] of routeFixtures) writeFileSync(join(reportDir, file), report(passed(title)))
    runRouteContractPilot({
      environment,
      reportDir,
      spawn(args, options) {
        const [file, fixture, name] = routeFixtures[calls++]!
        const path = join(reportDir, file)
        expect(existsSync(path)).toBe(false)
        expect(args).toEqual([
          process.execPath,
          '--no-env-file',
          'test',
          '--conditions=react-server',
          '--preload',
          '@adea-ai/ui/testing/solid-transform',
          '--timeout',
          '30000',
          '--test-name-pattern',
          `${name}$`,
          '--reporter=junit',
          '--reporter-outfile',
          path,
          fixture,
        ])
        expect(options).toEqual({
          stdout: 'inherit',
          stderr: 'inherit',
          env: { ...environment, ADEA_ALLOW_REMOTE_TEST_TARGET: undefined },
        })
        writeFileSync(path, report(passed(name), skipped(other)))
        return { exitCode: 0 }
      },
    })
    expect(calls).toBe(2)
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
  }
})

test('reports both families when Bun fails or produces no new receipt', () => {
  const reportDir = mkdtempSync(join(tmpdir(), 'route-contract-pilot-'))
  try {
    let calls = 0
    expect(() =>
      runRouteContractPilot({
        environment,
        reportDir,
        spawn: () => ({ exitCode: calls++ === 0 ? 17 : 0 }),
      })
    ).toThrow(/agent: Bun exited with status 17\nmachines:.*route-contract-machines\.xml/)
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
  }
})

test('a missing database fails preflight and clears old pilot reports', () => {
  const reportDir = mkdtempSync(join(tmpdir(), 'route-contract-pilot-'))
  try {
    for (const [file] of routeFixtures) writeFileSync(join(reportDir, file), report(passed(title)))
    const unrelated = join(reportDir, 'other-suite.xml')
    writeFileSync(unrelated, report(passed(other)))
    let calls = 0
    expect(() =>
      runRouteContractPilot({
        reportDir,
        environment: {},
        spawn: () => {
          calls += 1
          return { exitCode: 0 }
        },
      })
    ).toThrow('require the job’s disposable PostgreSQL service')
    expect(calls).toBe(0)
    expect(routeFixtures.map(([file]) => existsSync(join(reportDir, file)))).toEqual([false, false])
    expect(existsSync(unrelated)).toBe(true)
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
  }
})

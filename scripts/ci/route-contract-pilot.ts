import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseJunit } from '../evidence/junit'
import { assertLocalTestTargets } from '../orchestration/test-target-guard'

const cases = [
  {
    family: 'agent',
    file: 'apps/web/test/integration/route-family-live.test.ts',
    title: 'members, agent and task detail answer their client families',
  },
  {
    family: 'machines',
    file: 'apps/web/test/integration/runtime-node-connections.test.ts',
    title:
      'the live machine list groups active paths and hides forgotten nodes and audit timestamps',
  },
] as const

/** A silent skip is not evidence, even if Bun returned success. */
export function assertExecutedRouteContract(report: string, title: string): void {
  const receipt = parseJunit(report)
  if (receipt?.passCount !== 1 || !receipt.passed.has(title)) {
    throw new Error(`Expected one passing JUnit case named "${title}"`)
  }
}

function run() {
  assertLocalTestTargets({ ...process.env, ADEA_ALLOW_REMOTE_TEST_TARGET: undefined })
  if (!process.env.DATABASE_URL || !process.env.MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL) {
    throw new Error('Agent and Machines require the job’s disposable PostgreSQL service')
  }

  const failures: string[] = []
  // The two existing fixtures install different module mocks, so use separate processes.
  for (const { family, file, title } of cases) {
    const report = join('junit-reports', `route-contract-${family}.xml`)
    try {
      rmSync(report, { force: true })
      const result = Bun.spawnSync(
        [
          process.execPath,
          '--no-env-file',
          'test',
          '--conditions=react-server',
          '--preload',
          '@adea-ai/ui/testing/solid-transform',
          '--timeout',
          '30000',
          '--test-name-pattern',
          `${title}$`,
          '--reporter=junit',
          '--reporter-outfile',
          report,
          file,
        ],
        { stdout: 'inherit', stderr: 'inherit' }
      )
      if (result.exitCode !== 0) {
        throw new Error(`Bun exited with status ${result.exitCode}`)
      }
      assertExecutedRouteContract(readFileSync(report, 'utf8'), title)
    } catch (error) {
      failures.push(`${family}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

if (import.meta.main) run()

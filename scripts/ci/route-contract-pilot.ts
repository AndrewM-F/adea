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
  if (receipt?.passCount !== 1 || !receipt.passed.has(title) || receipt.failed.has(title)) {
    throw new Error(`Expected one passing JUnit case named "${title}"`)
  }
}

type PilotSpawn = (
  args: string[],
  options: { stdout: 'inherit'; stderr: 'inherit'; env: NodeJS.ProcessEnv }
) => { exitCode: number | null }

export function runRouteContractPilot({
  environment = process.env,
  reportDir = 'junit-reports',
  spawn = Bun.spawnSync,
}: {
  environment?: NodeJS.ProcessEnv
  reportDir?: string
  spawn?: PilotSpawn
} = {}): void {
  const reports = cases.map((selected) => ({
    ...selected,
    report: join(reportDir, `route-contract-${selected.family}.xml`),
  }))
  // A preflight failure must not upload a report left by an earlier invocation.
  for (const { report } of reports) rmSync(report, { force: true })
  const safeEnvironment = { ...environment, ADEA_ALLOW_REMOTE_TEST_TARGET: undefined }
  assertLocalTestTargets(safeEnvironment)
  if (!environment.DATABASE_URL || !environment.MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL) {
    throw new Error('Agent and Machines require the job’s disposable PostgreSQL service')
  }

  const failures: string[] = []
  // The two existing fixtures install different module mocks, so use separate processes.
  for (const { family, file, title, report } of reports) {
    try {
      const result = spawn(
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
        { stdout: 'inherit', stderr: 'inherit', env: safeEnvironment }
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

if (import.meta.main) runRouteContractPilot()

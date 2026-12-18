import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { Effect } from 'effect'
import { assertLocalTestTargets } from '../orchestration/test-target-guard.ts'
import {
  composePostgresImage,
  runWithPullFallback,
  withComposeImage,
} from '../ci/docker-pull-backoff.ts'
import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

const root = resolve(import.meta.dirname, '../..')

// Local development database shared with scripts/test-integration.ts.
// Used only when DATABASE_URL is not already set (CI provides its own).
const localDatabaseEnvironment = {
  DATABASE_URL: 'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable',
  DATABASE_URL_UNPOOLED:
    'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable',
  DATABASE_MIGRATION_URL:
    'postgresql://adea_local_migration:adea_local_migration@127.0.0.1:55432/adea?sslmode=disable',
}

function run(command: string, args: readonly string[], environment: NodeJS.ProcessEnv) {
  return hostSync(() => {
    const result = spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      env: environment,
      stdio: 'inherit',
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`)
    }
  })
}

// This caller is synchronous, so each attempt stays a blocking spawnSync. Output is
// captured to recognize the registry rate limit, and echoed once each attempt settles. A rate
// limit moves to the same digest on another registry before it backs off.
async function composeUpPostgres(): Promise<void> {
  const args = ['compose', 'up', '-d', '--wait', '--wait-timeout', '60', 'postgres']
  const result = await runWithPullFallback((image) => {
    const attempt = spawnSync('docker', args, {
      cwd: root,
      encoding: 'utf8',
      env: withComposeImage(process.env, image),
      stdio: 'pipe',
    })
    if (attempt.stdout) process.stdout.write(attempt.stdout)
    if (attempt.stderr) process.stderr.write(attempt.stderr)
    return attempt
  }, composePostgresImage(root))
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`docker ${args.join(' ')} failed with exit code ${result.status}`)
  }
}

/** The E2E database: the guard, the local Postgres when no target is given, then the schema. */
const mainEffect = Effect.gen(function* () {
  // An inherited DATABASE_URL must be a local or CI-created target before anything runs.
  yield* hostSync(() => assertLocalTestTargets())

  const usesExplicitDatabase = Boolean(process.env.DATABASE_URL)
  const environment: NodeJS.ProcessEnv = usesExplicitDatabase
    ? { ...process.env }
    : { ...process.env, ...localDatabaseEnvironment }

  if (!usesExplicitDatabase) {
    yield* hostNative(async () => {
      await composeUpPostgres()
    })
  }

  // The E2E web server boots the app, which reads and writes the database on
  // first request. Ensure the schema exists before Playwright starts.
  yield* run('bun', ['run', '--cwd', 'packages/db', 'db:verify'], environment)
})

await runHostMain(mainEffect)

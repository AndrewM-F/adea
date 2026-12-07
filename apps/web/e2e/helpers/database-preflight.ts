import { spawnSync } from 'node:child_process'

type Spawn = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; env: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe'] }
) => { error?: Error & { code?: string }; status: number | null; stderr: string }

/**
 * psql's environment: only what the URL names, so no inherited PG* variable
 * reroutes the connection (as scripts/database/database-health.mjs does; that module
 * cannot load under Playwright's loader).
 */
function libpqEnvironment(rawUrl: string): NodeJS.ProcessEnv {
  const url = new URL(rawUrl)
  const kept = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^PG/i.test(name))
  )
  return {
    ...kept,
    PGCONNECT_TIMEOUT: '5',
    PGDATABASE: url.pathname.slice(1),
    PGHOST: url.hostname,
    PGPASSWORD: decodeURIComponent(url.password),
    PGPORT: url.port || '5432',
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
    PGUSER: decodeURIComponent(url.username),
  }
}

/** The role or database PostgreSQL said is missing, as it named it, or null. */
export function missingDatabaseObject(stderr: string): string | null {
  return /\b(role|database) "[^"]+" does not exist/.exec(stderr)?.[0] ?? null
}

/**
 * Connects once to the database the e2e web server will use. A missing role or
 * database is a setup fault that would otherwise surface as a page that never
 * draws, minutes later: it fails here, naming what is missing and the one-time
 * rename. Anything else (no psql, no server, a refused query) is left to the
 * tests, which report a real outage themselves.
 */
export function assertE2eDatabaseReady(
  databaseUrl: string | undefined,
  spawn: Spawn = spawnSync as unknown as Spawn
): void {
  if (!databaseUrl) return
  const result = spawn('psql', ['--no-psqlrc', '--tuples-only', '--command', 'SELECT 1'], {
    encoding: 'utf8',
    env: libpqEnvironment(databaseUrl),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error || result.status === 0) return
  const missing = missingDatabaseObject(result.stderr ?? '')
  if (!missing) return
  throw new Error(
    `The e2e database is not ready: ${missing}. If this machine's PostgreSQL still has the agent_hq names, run \`bun run db:rename-local\` once.`
  )
}

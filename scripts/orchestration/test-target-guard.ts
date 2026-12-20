// Fail-closed targets for tests and dev probes.
//
// A test run must reach only local services (loopback Postgres and web servers).
// A database URL or base URL inherited from a developer's shell or an agent's
// environment can point at production; nothing in the test lanes may then run
// against it silently. Everything that is not provably local is refused unless
// the caller names the exact host in ADEA_ALLOW_REMOTE_TEST_TARGET, and the
// production hosts are refused even then.
//
// The pull-request database lane proves a disposable loopback instance and
// nothing else, so no CI lane supplies a remote database host: there is no
// ephemeral branch, no provider API and no CI-provided host allowlist.
//
// A developer may still name one exact host in ADEA_ALLOW_REMOTE_TEST_TARGET,
// exactly as before this change, and that host is then accepted. A production
// host is never accepted, however it is named.
//
// Errors name the variable and the host, never the credentials in the URL.

/** The environment a caller inspects: the process environment, or a test's stand-in for it. */
export type TargetEnvironment = Readonly<Record<string, string | undefined>>

/** 'local' is provably loopback, 'production' is a known production host, 'remote' is anything else. */
export type TargetClassification = 'local' | 'production' | 'remote'

/** What a Postgres connection string actually reaches, once the driver's reading is applied. */
export interface EffectiveDatabaseTarget {
  readonly hosts: string[]
  readonly role: string
  /** The driver would not read the URL the way it looks: a `host`/`hostaddr` query or an escaped authority. */
  readonly ambiguous: boolean
  /** Where the hosts came from: the URL's authority, or the inherited PGHOST. */
  readonly source: 'url' | 'PGHOST'
}

/** Variables that carry a Postgres connection string into test lanes. */
const DATABASE_TARGET_VARIABLES: readonly string[] = [
  'AUTH_DATABASE_URL',
  'DATABASE_URL',
  'DATABASE_URL_UNPOOLED',
  'DATABASE_MIGRATION_URL',
  'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL',
]

/** Variables that point a suite at an already-running server. */
const HTTP_TARGET_VARIABLES: readonly string[] = [
  'PERF_BASE_URL',
  'ADEA_ACCEPTANCE_URL',
  'CONTROL_PLANE_ORIGIN',
  'AUTH_BASE_URL',
]

/**
 * Hosts that serve production. No allowance variable and no CI host list can
 * make a test target of these; `ADEA_PRODUCTION_TARGET_HOSTS` (comma-separated)
 * adds more, such as the production database hosts, which this repository does
 * not record. `apps/web/test/cloudflare-config.test.ts` pins the Worker's
 * production origins to this list.
 */
export const PRODUCTION_TARGET_HOSTS: readonly string[] = [
  'adea.dev',
  'www.adea.dev',
  'updates.adea.dev',
  'octy.ink',
  'www.octy.ink',
  'guest.octy.ink',
  'adea-web.adea-ai.workers.dev',
  'octy-web.adea-ai.workers.dev',
  'agent-sim.adea-ai.workers.dev',
  'control-planecontrol-api-production.up.railway.app',
  'control-planecontrol-api.railway.internal',
]

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost')
}

function hostList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
}

function productionHosts(env: TargetEnvironment): ReadonlySet<string> {
  return new Set([...PRODUCTION_TARGET_HOSTS, ...hostList(env.ADEA_PRODUCTION_TARGET_HOSTS)])
}

function dropPort(entry: string): string {
  // `[::1]:5432` -> `[::1]`; `host:5432` -> `host`.
  if (entry.startsWith('[')) return entry.slice(0, entry.indexOf(']') + 1) || entry
  return entry.split(':')[0]
}

/**
 * Conservatively classify the PostgreSQL target. For ordinary URLs the host
 * follows postgres.js 4.0.0 (`parseUrl`/`hosts` in its `src/index.js`):
 *
 * - `?host=` overrides the authority in v4. Both `host` and `hostaddr` query
 *   parameters are refused as ambiguous, regardless of their value.
 * - an empty authority (`postgresql:///db`) falls back to the inherited
 *   `PGHOST`, then `localhost`. So a socket-looking URL with no host reaches
 *   whatever `PGHOST` names.
 * - a comma-separated authority lists several hosts, tried in turn.
 * - percent-encoded socket authorities are refused rather than classified as
 *   local; v4 decodes them and can treat them as socket paths.
 *
 * `ambiguous` is set for anything the driver would not read the way the URL
 * suggests (the query parameters above), so the caller can refuse it.
 */
export function effectiveDatabaseTarget(
  value: unknown,
  env: TargetEnvironment = process.env
): EffectiveDatabaseTarget | undefined {
  if (typeof value !== 'string') return undefined
  if (!/^postgres(?:ql)?:\/\//.test(value)) return undefined

  const afterScheme = value.slice(value.indexOf('://') + 3)
  const authority = afterScheme.split(/[?/]/)[0]
  let hostPart: string
  try {
    hostPart = decodeURIComponent(authority.slice(authority.indexOf('@') + 1))
  } catch {
    return undefined
  }
  // The driver parses the URL with a multi-host list cut down to its first host.
  let url: URL
  try {
    url = new URL(value.replace(hostPart, hostPart.split(',')[0]))
  } catch {
    return undefined
  }
  let hosts: string[] = hostPart.includes(',') ? hostPart.split(',').map(dropPort) : [url.hostname]
  hosts = hosts.map((host) => host.trim().toLowerCase())
  let source: EffectiveDatabaseTarget['source'] = 'url'
  if (hosts.every((host) => host === '')) {
    hosts = hostList(env.PGHOST).map(dropPort)
    source = 'PGHOST'
    if (hosts.length === 0) hosts = ['localhost']
  }
  let role = ''
  try {
    role = decodeURIComponent(url.username)
  } catch {
    // An undecodable role is not a CI role.
  }
  const ambiguous =
    authority.slice(authority.lastIndexOf('@') + 1).includes('%') ||
    url.searchParams.has('host') ||
    url.searchParams.has('hostaddr')
  return { hosts, role, ambiguous, source }
}

function isLocalDatabaseHost(host: string): boolean {
  // A socket directory can only come from PGHOST; it is a local transport.
  return isLoopbackHost(host) || host.startsWith('/')
}

/**
 * 'local' (every effective host is loopback or a unix socket), 'production'
 * (a known production host), or 'remote' (anything else, including a value
 * that does not parse or whose host is ambiguous).
 */
export function classifyDatabaseTarget(
  value: string,
  env: TargetEnvironment = process.env
): TargetClassification {
  const target = effectiveDatabaseTarget(value, env)
  if (!target) return 'remote'
  const denied = productionHosts(env)
  if (target.hosts.some((host) => denied.has(host))) return 'production'
  if (target.ambiguous) return 'remote'
  if (target.hosts.every(isLocalDatabaseHost)) return 'local'
  return 'remote'
}

/**
 * 'local' (an HTTP(S) URL on loopback), 'production' (a host this repository
 * knows to serve production), or 'remote'.
 */
export function classifyHttpTarget(
  value: string,
  env: TargetEnvironment = process.env
): TargetClassification {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'remote'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'remote'
  const host = url.hostname.toLowerCase()
  if (productionHosts(env).has(host)) return 'production'
  if (isLoopbackHost(host)) return 'local'
  return 'remote'
}

function describeDatabaseHost(value: string, env: TargetEnvironment): string {
  const target = effectiveDatabaseTarget(value, env)
  if (!target) return '(unparseable)'
  const hosts = target.hosts.join(',')
  const via = target.source === 'PGHOST' ? ' via PGHOST' : ''
  return `${hosts}${via}${target.ambiguous ? ' (database host is ambiguous)' : ''}`
}

function describeHttpHost(value: string): string {
  try {
    return new URL(value).hostname || '(none)'
  } catch {
    return '(unparseable)'
  }
}

/**
 * Throws when a configured test target is not local, or is a production host.
 * A remote target is accepted only when every host it reaches is named in
 * ADEA_ALLOW_REMOTE_TEST_TARGET (comma-separated exact hostnames) and none is
 * a production host; an ambiguous database URL is never accepted. Unset
 * variables are fine: tests that need one fail on their own.
 */
export function assertLocalTestTargets(env: TargetEnvironment = process.env): void {
  const allowedHosts = new Set(hostList(env.ADEA_ALLOW_REMOTE_TEST_TARGET))
  const refused: string[] = []
  const check = (name: string, kind: 'database' | 'http'): void => {
    const value = env[name]
    if (!value) return
    const database = kind === 'database'
    const classification = database
      ? classifyDatabaseTarget(value, env)
      : classifyHttpTarget(value, env)
    if (classification === 'local') return
    const label = database ? describeDatabaseHost(value, env) : describeHttpHost(value)
    if (classification === 'production') {
      refused.push(`${name} (production host ${label}; no override)`)
      return
    }
    const hosts = database
      ? (effectiveDatabaseTarget(value, env)?.hosts ?? [])
      : [describeHttpHost(value).toLowerCase()]
    const ambiguous = database && effectiveDatabaseTarget(value, env)?.ambiguous
    if (!ambiguous && hosts.length > 0 && hosts.every((host) => allowedHosts.has(host))) return
    refused.push(`${name} (host ${label})`)
  }
  for (const name of DATABASE_TARGET_VARIABLES) check(name, 'database')
  for (const name of HTTP_TARGET_VARIABLES) check(name, 'http')
  if (refused.length > 0) {
    throw new Error(
      `Refusing to run tests against a non-local target: ${refused.join(', ')}. ` +
        'Tests use loopback services only. To target another host on purpose, ' +
        'name that exact host in ADEA_ALLOW_REMOTE_TEST_TARGET; production hosts are never accepted.'
    )
  }
}

// Test-only target policy. The runner accepts no externally supplied database URL.

/** A process environment, as a child process receives it. */
type Environment = Readonly<Record<string, string | undefined>>

/** A mutable process environment, as the runner pins it for its children. */
type MutableEnvironment = Record<string, string | undefined>

/**
 * The exact loopback PostgreSQL target the provisioner owns.
 *
 * The value arrives from the environment or from a test, so it is narrowed
 * here rather than trusted: an unset or non-string value is invalid for the
 * same reason a malformed one is.
 */
export function assertProvisionedLoopback(value: unknown): string {
  if (typeof value !== 'string') throw new Error('invalid provisioner target')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('invalid provisioner target')
  }
  if (
    url.protocol !== 'postgresql:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.port === '0' ||
    url.pathname !== '/postgres' ||
    url.username !== 'postgres' ||
    !url.password ||
    url.hash ||
    url.search !== '?sslmode=disable'
  ) {
    throw new Error('expected exact provisioner-owned loopback PostgreSQL target')
  }
  return value
}

/** The inherited process settings a child may keep, and nothing else. */
function processEnvironment(inherited: Environment): Record<string, string> {
  const result: Record<string, string> = {}
  // Deliberately exclude inherited database/auth/mail/provider/PG routing settings.
  for (const key of ['PATH', 'TMPDIR', 'LANG']) {
    const value = inherited[key]
    if (value) result[key] = value
  }
  return result
}

export function fixtureEnvironment(
  provisionedUrl: string,
  inherited: Environment = process.env
): Record<string, string> {
  assertProvisionedLoopback(provisionedUrl)
  return {
    ...processEnvironment(inherited),
    MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL: provisionedUrl,
  }
}

export function memoryEnvironment(
  sourceRoot: string,
  inherited: Environment = process.env
): Record<string, string> {
  return {
    ...processEnvironment(inherited),
    FRESH_AUTH_ACCEPTANCE: '1',
    FRESH_AUTH_SOURCE_ROOT: sourceRoot,
  }
}

/**
 * The exact local Docker endpoint, narrowed from the metadata a Docker
 * context reports.
 */
function assertLocalDockerEndpoint(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    (!value.startsWith('unix:///') && !value.startsWith('npipe:////./pipe/'))
  ) {
    throw new Error('fresh-schema provisioning requires a local Docker socket endpoint')
  }
  return value
}

// inspect reads context metadata only; it must never contact a Docker daemon.
export function resolveLocalDockerEndpoint(inherited: Environment, inspect: () => string): string {
  if (inherited.DOCKER_TLS_VERIFY || inherited.DOCKER_CERT_PATH) {
    throw new Error('fresh-schema provisioning refuses Docker TLS overrides')
  }
  if (inherited.DOCKER_HOST) assertLocalDockerEndpoint(inherited.DOCKER_HOST)
  let contextEndpoint: unknown
  try {
    contextEndpoint = JSON.parse(inspect())
  } catch {
    throw new Error('could not inspect the selected Docker context endpoint')
  }
  const endpoint = assertLocalDockerEndpoint(contextEndpoint)
  // Reject remote configured targets even if another override would hide them.
  return inherited.DOCKER_CONTEXT ? endpoint : inherited.DOCKER_HOST || endpoint
}

/**
 * Pin one runner process, including its children and cleanup, to its validated
 * local endpoint. Context/TLS overrides cannot supersede the pinned host.
 * No persistent Docker settings or parent-process environment are changed.
 */
export function pinLocalDockerEndpoint(
  environment: MutableEnvironment,
  inspect: () => string
): string {
  const endpoint = resolveLocalDockerEndpoint(environment, inspect)
  environment.DOCKER_HOST = endpoint
  delete environment.DOCKER_CONTEXT
  delete environment.DOCKER_TLS_VERIFY
  delete environment.DOCKER_CERT_PATH
  return endpoint
}

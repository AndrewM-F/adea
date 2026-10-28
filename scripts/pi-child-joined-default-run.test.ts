import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  claimResource,
  claimSharedResource,
  leasePath,
  resourceIdentity,
  runTokenFor,
} from './integration-resource-lease.mjs'

const nodePath = Bun.which('node')
if (!nodePath) throw new Error('NODE_REQUIRED_FOR_CHILD_JOINED_RUNNER_FIXTURE')
const root = fileURLToPath(new URL('..', import.meta.url))

test('an unset run ID produces an identity the real child target guard accepts, then settles cleanup', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-child-joined-default-run-'))
  try {
    const fixtureRoot = join(directory, 'adea')
    const scripts = join(fixtureRoot, 'scripts')
    const bin = join(directory, 'bin')
    const leaseDirectory = join(directory, 'leases')
    mkdirSync(scripts, { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(fixtureRoot, 'compose.yml'), 'services: {}\n')

    for (const file of [
      'test-integration.mjs',
      'integration-test-child.mjs',
      'integration-resource-lease.mjs',
      'pi-child-joined-target.mjs',
      'disposable-postgres-volume-cleanup.mjs',
    ]) {
      writeFileSync(join(scripts, file), readFileSync(join(root, 'scripts', file)))
    }
    writeFileSync(
      join(scripts, 'test-target-guard.mjs'),
      'export function assertLocalTestTargets() {}\n'
    )
    writeFileSync(
      join(scripts, 'pi-child-joined-preflight.mjs'),
      `export async function verifyChildJoinedPackages(environment) {
        if (!environment.PI_FACTORY_MANIFEST || !environment.ADEA_CONTROL_PLANE_SOURCE ||
            !environment.PI_FACTORY_BUN || !environment.PI_FACTORY_REGISTRY_ARCHIVES)
          throw new Error('SYNTHETIC_PREFLIGHT_INPUT_MISSING');
      }\n`
    )
    writeFileSync(
      join(scripts, 'self-hosted-auth-lifecycle.ts'),
      'export function proveSelfHostedAuthLifecycle() {}\n'
    )
    writeFileSync(
      join(scripts, 'integration-inventory.mjs'),
      `export function parseIntegrationShard() { return null }
       export function discoverIntegrationInventory() { return {} }
       export function planIntegrationRun() { return { packageFiles: [], routeFiles: [] } }\n`
    )
    writeFileSync(
      join(scripts, 'capture-provisioning.mjs'),
      `export const captureProvisioningDatabaseUrlVariable = 'UNUSED'
       export function startCaptureProvisioning() { throw new Error('UNEXPECTED_CAPTURE_PROVISIONING') }\n`
    )
    writeFileSync(
      join(scripts, 'docker-pull-backoff.mjs'),
      `export function composePostgresImage() { return 'synthetic-image' }
       export function withComposeImage(environment) { return environment }
       export async function runWithPullFallback(attempt) { return attempt('synthetic-image') }
       export async function captureCommand() { return { status: 0, stdout: '', stderr: '' } }\n`
    )
    writeFileSync(join(scripts, 'database-health.mjs'), 'process.exit(0)\n')

    const checkerPath = join(scripts, 'assert-child-target.mjs')
    writeFileSync(
      checkerPath,
      `import { assertOwnedChildJoinedTarget } from './pi-child-joined-target.mjs'
       const { lease } = assertOwnedChildJoinedTarget()
       if (lease.owner.pid !== process.ppid || lease.owner.hostname !== process.env.FIXTURE_HOSTNAME)
         throw new Error('FIXTURE_CHILD_PARENT_BINDING_MISMATCH')
       console.log('CHILD_TARGET_ACCEPTED ' + lease.runId)\n`
    )

    const bunShim = join(bin, 'bun')
    writeFileSync(
      bunShim,
      `#!/bin/sh
       for argument in "$@"; do
         if [ "$argument" = "test" ]; then
           exec "$FIXTURE_NODE" "$FIXTURE_CHILD_CHECKER"
         fi
       done
       exit 0
      `
    )
    chmodSync(bunShim, 0o755)

    const dockerFixture = join(directory, 'docker-fixture.mjs')
    writeFileSync(
      dockerFixture,
      `import { readFileSync, writeFileSync } from 'node:fs'
       const args = process.argv.slice(2)
       const statePath = process.env.FIXTURE_DOCKER_STATE
       const state = JSON.parse(readFileSync(statePath, 'utf8'))
       const done = (status = 0, stdout = '', stderr = '') => {
         process.stdout.write(stdout); process.stderr.write(stderr); process.exit(status)
       }
       if (args[0] === 'info') done(0, '/tmp\\n')
       if (args[0] === 'compose' && args.includes('ps')) done()
       if (args[0] === 'inspect') {
         const formatted = args.includes('--format')
         const name = args.at(-1)
         if (state.containers.includes(name)) done(1, '', 'Error: No such container: ' + name + '\\n')
         if (formatted) done(0, name.replace(/-postgres-1$/, '') + '\\n')
         done()
       }
       if (args[0] === 'volume' && args[1] === 'inspect') {
         const formatted = args.includes('--format')
         const name = args.at(-1)
         if (state.volumes.includes(name)) done(1, '', 'Error: no such volume: ' + name + '\\n')
         if (formatted) done(0, name.replace(/_agent-hq-postgres-data$/, '') + '\\n')
         done()
       }
       if (args[0] === 'network' && args[1] === 'inspect') {
         const formatted = args.includes('--format')
         const name = args.at(-1)
         if (state.networks.includes(name)) done(1, '', 'Error: no such network: ' + name + '\\n')
         if (formatted) done(0, name.replace(/_default$/, '') + '\\n')
         done()
       }
       if (args[0] === 'rm' && args[1] === '--force') state.containers.push(args[2])
       if (args[0] === 'volume' && args[1] === 'rm') state.volumes.push(args[2])
       if (args[0] === 'network' && args[1] === 'rm') state.networks.push(args[2])
       writeFileSync(statePath, JSON.stringify(state))
       done()\n`
    )
    const dockerShim = join(bin, 'docker')
    writeFileSync(dockerShim, `#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_DOCKER" "$@"\n`)
    chmodSync(dockerShim, 0o755)
    const dockerStatePath = join(directory, 'docker-state.json')
    writeFileSync(dockerStatePath, JSON.stringify({ containers: [], volumes: [], networks: [] }))

    const environment = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FIXTURE_NODE: nodePath,
      FIXTURE_CHILD_CHECKER: checkerPath,
      FIXTURE_DOCKER: dockerFixture,
      FIXTURE_DOCKER_STATE: dockerStatePath,
      FIXTURE_HOSTNAME: hostname(),
      ADEA_INTEGRATION_RESOURCE_MODE: 'disposable',
      ADEA_INTEGRATION_LEASE_DIR: leaseDirectory,
      ADEA_CONTROL_PLANE_SOURCE: '/synthetic/clean-cp',
      PI_FACTORY_SOURCE_PIN: 'source-forward.json',
      PI_FACTORY_MANIFEST: '/synthetic/manifest.json',
      PI_FACTORY_BUN: '/synthetic/pinned-bun',
      PI_FACTORY_REGISTRY_ARCHIVES: '/synthetic/registry-archives',
    }
    delete environment.ADEA_INTEGRATION_RUN_ID
    delete environment.ADEA_POSTGRES_PORT
    delete environment.ADEA_INTEGRATION_DISK_FLOOR_BYTES
    delete environment.ADEA_INTEGRATION_DISK_REQUIRED_BYTES
    delete environment.DATABASE_URL
    delete environment.DATABASE_URL_UNPOOLED
    delete environment.DATABASE_MIGRATION_URL

    const result = spawnSync(
      process.execPath,
      [join(scripts, 'test-integration.mjs'), '--control-plane-child-sdk'],
      {
        cwd: fixtureRoot,
        env: environment,
        encoding: 'utf8',
        timeout: 30000,
      }
    )
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('CHILD_TARGET_ACCEPTED run-')

    const leaseFiles = readdirSync(leaseDirectory).filter((name) => name.endsWith('.json'))
    expect(leaseFiles).toHaveLength(1)
    const lease = JSON.parse(readFileSync(join(leaseDirectory, leaseFiles[0]), 'utf8'))
    expect(lease.runId).toMatch(/^run-/)
    expect(lease.state).toBe('released')
    expect(lease.cleanup).toMatchObject({ decision: 'remove', errors: [] })
    const claimPath = join(
      leaseDirectory,
      'claims',
      `${lease.identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    )
    expect(existsSync(claimPath)).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function createRefusalFixture({
  runId,
  port,
  existingResource,
  injectAt,
}: {
  runId?: string
  port?: string
  existingResource?: 'container' | 'volume' | 'network'
  injectAt?: 'docker-info' | 'bun-build'
}) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-child-joined-refusal-'))
  const fixtureRoot = join(directory, 'adea')
  const scripts = join(fixtureRoot, 'scripts')
  const bin = join(directory, 'bin')
  const leaseDirectory = join(directory, 'leases')
  const dockerCalls = join(directory, 'docker-calls.jsonl')
  const bunCalls = join(directory, 'bun-calls.txt')
  const otherCalls = join(directory, 'other-calls.txt')
  const dockerStatePath = join(directory, 'docker-state.json')
  const injectionPath = join(directory, 'injection.json')
  mkdirSync(scripts, { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(fixtureRoot, 'compose.yml'), 'services: {}\n')
  for (const file of [
    'test-integration.mjs',
    'integration-test-child.mjs',
    'integration-resource-lease.mjs',
    'pi-child-joined-target.mjs',
    'disposable-postgres-volume-cleanup.mjs',
  ]) {
    writeFileSync(join(scripts, file), readFileSync(join(root, 'scripts', file)))
  }
  writeFileSync(
    join(scripts, 'test-target-guard.mjs'),
    'export function assertLocalTestTargets() {}\n'
  )
  writeFileSync(
    join(scripts, 'pi-child-joined-preflight.mjs'),
    `import { appendFileSync } from 'node:fs'
     export async function verifyChildJoinedPackages(environment) {
       if (!environment.PI_FACTORY_MANIFEST || !environment.ADEA_CONTROL_PLANE_SOURCE ||
           !environment.PI_FACTORY_BUN || !environment.PI_FACTORY_REGISTRY_ARCHIVES)
         throw new Error('SYNTHETIC_PREFLIGHT_INPUT_MISSING')
       appendFileSync(process.env.FIXTURE_OTHER_CALLS, 'package-preflight\\n')
     }\n`
  )
  writeFileSync(
    join(scripts, 'self-hosted-auth-lifecycle.ts'),
    'export function proveSelfHostedAuthLifecycle() {}\n'
  )
  writeFileSync(
    join(scripts, 'integration-inventory.mjs'),
    `export function parseIntegrationShard() { return null }
     export function discoverIntegrationInventory() { return {} }
     export function planIntegrationRun() { return { packageFiles: [], routeFiles: [] } }\n`
  )
  writeFileSync(
    join(scripts, 'capture-provisioning.mjs'),
    `export const captureProvisioningDatabaseUrlVariable = 'UNUSED'
     export function startCaptureProvisioning() { throw new Error('UNEXPECTED_CAPTURE_PROVISIONING') }\n`
  )
  writeFileSync(
    join(scripts, 'docker-pull-backoff.mjs'),
    `import { appendFileSync } from 'node:fs'
     export function composePostgresImage() { return 'synthetic-image' }
     export function withComposeImage(environment) { return environment }
     export async function runWithPullFallback(attempt) { return attempt('synthetic-image') }
     export async function captureCommand() {
       appendFileSync(process.env.FIXTURE_OTHER_CALLS, 'compose-start\\n')
       return { status: 0, stdout: '', stderr: '' }
     }\n`
  )
  writeFileSync(
    join(scripts, 'database-health.mjs'),
    `import { appendFileSync } from 'node:fs'
     appendFileSync(process.env.FIXTURE_OTHER_CALLS, 'database-health\\n')\n`
  )
  const injectorPath = join(scripts, 'inject-ownership.mjs')
  writeFileSync(
    injectorPath,
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
     const statePath = process.env.FIXTURE_DOCKER_STATE
     const state = JSON.parse(readFileSync(statePath, 'utf8'))
     if (!state.injected) {
       const injection = JSON.parse(readFileSync(process.env.FIXTURE_INJECTION_PATH, 'utf8'))
       if (injection.leaseDirectory && injection.leasePath && injection.leaseBytes) {
         mkdirSync(injection.leaseDirectory, { recursive: true })
         writeFileSync(injection.leasePath, injection.leaseBytes)
       }
       if (injection.claimPath && injection.claimBytes) {
         mkdirSync(injection.claimDirectory, { recursive: true })
         writeFileSync(injection.claimPath, injection.claimBytes)
       }
       state.injected = true
       state.injectedResource = injection.existingResource ?? null
       writeFileSync(statePath, JSON.stringify(state))
     }\n`
  )

  const checkerPath = join(scripts, 'assert-child-target.mjs')
  writeFileSync(
    checkerPath,
    `import { assertOwnedChildJoinedTarget } from './pi-child-joined-target.mjs'
     assertOwnedChildJoinedTarget()
     console.log('CHILD_TARGET_ACCEPTED')\n`
  )
  const bunShim = join(bin, 'bun')
  writeFileSync(
    bunShim,
    `#!/bin/sh
     printf '%s\\n' "$*" >> "$FIXTURE_BUN_CALLS"
     if [ "$1" = "run" ] && [ "$FIXTURE_INJECT_AT" = "bun-build" ] && [ -n "$FIXTURE_INJECTION_PATH" ]; then
       "$FIXTURE_NODE" "$FIXTURE_INJECTOR"
     fi
     for argument in "$@"; do
       if [ "$argument" = "test" ]; then exec "$FIXTURE_NODE" "$FIXTURE_CHILD_CHECKER"; fi
     done
     exit 0\n`
  )
  chmodSync(bunShim, 0o755)
  const dockerFixture = join(directory, 'docker-fixture.mjs')
  writeFileSync(
    dockerFixture,
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
     import { pathToFileURL } from 'node:url'
     const args = process.argv.slice(2)
     appendFileSync(process.env.FIXTURE_DOCKER_CALLS, JSON.stringify(args) + '\\n')
     const statePath = process.env.FIXTURE_DOCKER_STATE
     const state = JSON.parse(readFileSync(statePath, 'utf8'))
     if (args[0] === 'info' && process.env.FIXTURE_INJECT_AT === 'docker-info' && process.env.FIXTURE_INJECTION_PATH)
       await import(pathToFileURL(process.env.FIXTURE_INJECTOR).href)
     const resource = state.injected ? state.injectedResource : process.env.FIXTURE_EXISTING_RESOURCE
     const prefixes = {
       container: 'label=com.docker.compose.project=',
       volume: 'label=com.docker.compose.project=',
       network: 'label=com.docker.compose.project=',
     }
     const family = args[0] === 'ps' ? 'container' : args[0] === 'volume' ? 'volume' : args[0] === 'network' ? 'network' : null
     if (family && resource === family && args.includes('--filter')) {
       const filter = args[args.indexOf('--filter') + 1]
       const projectPrefix = prefixes[family]
       const project = filter.startsWith(projectPrefix) ? filter.slice(projectPrefix.length) : null
       const suffix = family === 'container' ? '-postgres-1' : family === 'volume' ? '_agent-hq-postgres-data' : '_default'
       const expectedName = project ? project + suffix : null
       if (filter === projectPrefix + project || filter === 'name=' + expectedName) {
         process.stdout.write(expectedName + '\\n')
       }
     }
     if (args[0] === 'info') process.stdout.write('/tmp\\n')
     if (args[0] === 'compose' && args.includes('ps')) process.stdout.write('')
     if (args[0] === 'inspect') {
       const name = args.at(-1)
       const formatted = args.includes('--format')
       if (state.removedContainers.includes(name)) {
         process.stderr.write('Error: No such container: ' + name + '\\n')
         process.exit(1)
       }
       if (formatted) process.stdout.write(name.replace(/-postgres-1$/, '') + '\\n')
     }
     if (args[0] === 'volume' && args[1] === 'inspect') {
       const name = args.at(-1)
       const formatted = args.includes('--format')
       if (state.removedVolumes.includes(name)) {
         process.stderr.write('Error: no such volume: ' + name + '\\n')
         process.exit(1)
       }
       if (formatted) process.stdout.write(name.replace(/_agent-hq-postgres-data$/, '') + '\\n')
     }
     if (args[0] === 'network' && args[1] === 'inspect') {
       const name = args.at(-1)
       const formatted = args.includes('--format')
       if (state.removedNetworks.includes(name)) {
         process.stderr.write('Error: no such network: ' + name + '\\n')
         process.exit(1)
       }
       if (formatted) process.stdout.write(name.replace(/_default$/, '') + '\\n')
     }
     if (args[0] === 'rm' && args[1] === '--force') state.removedContainers.push(args[2])
     if (args[0] === 'volume' && args[1] === 'rm') state.removedVolumes.push(args[2])
     if (args[0] === 'network' && args[1] === 'rm') state.removedNetworks.push(args[2])
     writeFileSync(statePath, JSON.stringify(state))
     process.exit(0)\n`
  )
  const dockerShim = join(bin, 'docker')
  writeFileSync(dockerShim, `#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_DOCKER" "$@"\n`)
  chmodSync(dockerShim, 0o755)

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FIXTURE_NODE: nodePath,
    FIXTURE_CHILD_CHECKER: checkerPath,
    FIXTURE_DOCKER: dockerFixture,
    FIXTURE_INJECTOR: injectorPath,
    FIXTURE_DOCKER_CALLS: dockerCalls,
    FIXTURE_DOCKER_STATE: dockerStatePath,
    FIXTURE_BUN_CALLS: bunCalls,
    FIXTURE_OTHER_CALLS: otherCalls,
    FIXTURE_INJECT_AT: injectAt ?? 'docker-info',
    ...(existingResource ? { FIXTURE_EXISTING_RESOURCE: existingResource } : {}),
    ADEA_INTEGRATION_RESOURCE_MODE: 'disposable',
    ADEA_INTEGRATION_LEASE_DIR: leaseDirectory,
    ADEA_CONTROL_PLANE_SOURCE: '/synthetic/clean-cp',
    PI_FACTORY_SOURCE_PIN: 'source-forward.json',
    PI_FACTORY_MANIFEST: '/synthetic/manifest.json',
    PI_FACTORY_BUN: '/synthetic/pinned-bun',
    PI_FACTORY_REGISTRY_ARCHIVES: '/synthetic/registry-archives',
  }
  delete environment.ADEA_INTEGRATION_RUN_ID
  delete environment.ADEA_POSTGRES_PORT
  delete environment.DATABASE_URL
  delete environment.DATABASE_URL_UNPOOLED
  delete environment.DATABASE_MIGRATION_URL
  writeFileSync(
    dockerStatePath,
    JSON.stringify({
      injected: false,
      injectedResource: null,
      removedContainers: [],
      removedVolumes: [],
      removedNetworks: [],
    })
  )
  if (runId !== undefined) environment.ADEA_INTEGRATION_RUN_ID = runId
  if (port !== undefined) environment.ADEA_POSTGRES_PORT = port

  return {
    directory,
    fixtureRoot,
    scripts,
    leaseDirectory,
    dockerCalls,
    injectionPath,
    bunCalls,
    otherCalls,
    environment,
    setInjection(injection: {
      leaseDirectory?: string
      leasePath?: string
      leaseBytes?: string
      claimDirectory?: string
      claimPath?: string
      claimBytes?: string
      existingResource?: 'container' | 'volume' | 'network'
    }) {
      writeFileSync(injectionPath, JSON.stringify(injection))
      environment.FIXTURE_INJECTION_PATH = injectionPath
    },
    run() {
      return spawnSync(
        process.execPath,
        [join(scripts, 'test-integration.mjs'), '--control-plane-child-sdk'],
        { cwd: fixtureRoot, env: environment, encoding: 'utf8', timeout: 30000 }
      )
    },
  }
}

function seedStaleLease(
  fixtureDirectory: string,
  leaseDirectory: string,
  runId: string,
  port: string,
  withClaim: boolean
) {
  const seedDirectory = join(fixtureDirectory, 'seed-records')
  const identity = resourceIdentity({
    mode: 'disposable',
    runToken: runTokenFor(runId),
    port,
  })
  const owner = { pid: 2_000_000_000, hostname: hostname(), startedAt: 'stale-owner' }
  if (withClaim) {
    const shared = claimSharedResource({
      directory: seedDirectory,
      resourceKey: identity.label,
      runId,
      identity,
      owner,
      isProcessAlive: () => false,
    })
    if (shared.decision !== 'granted') throw new Error('STALE_TEST_CLAIM_SETUP_FAILED')
  }
  const lease = claimResource({
    directory: seedDirectory,
    runId,
    mode: 'disposable',
    identity,
    owner,
    isProcessAlive: () => false,
  })
  if (lease.decision !== 'granted') throw new Error('STALE_TEST_LEASE_SETUP_FAILED')
  const seedClaimPath = join(
    seedDirectory,
    'claims',
    `${identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
  )
  return {
    identity,
    leasePath: leasePath(leaseDirectory, runId),
    leaseBytes: readFileSync(leasePath(seedDirectory, runId), 'utf8'),
    claimDirectory: join(leaseDirectory, 'claims'),
    claimPath: join(
      leaseDirectory,
      'claims',
      `${identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    ),
    ...(withClaim ? { claimBytes: readFileSync(seedClaimPath, 'utf8') } : {}),
  }
}

test('a retained explicit run with another port is refused before mutation or external work', () => {
  const fixture = createRefusalFixture({ runId: 'retained-child-run', port: '44974' })
  try {
    const runId = 'retained-child-run'
    const oldIdentity = resourceIdentity({
      mode: 'disposable',
      runToken: runTokenFor(runId),
      port: '44973',
    })
    const oldOwner = { pid: 2_000_000_000, hostname: hostname(), startedAt: 'stale-owner' }
    const shared = claimSharedResource({
      directory: fixture.leaseDirectory,
      resourceKey: oldIdentity.label,
      runId,
      identity: oldIdentity,
      owner: oldOwner,
      isProcessAlive: () => false,
    })
    expect(shared.decision).toBe('granted')
    const lease = claimResource({
      directory: fixture.leaseDirectory,
      runId,
      mode: 'disposable',
      identity: oldIdentity,
      owner: oldOwner,
      isProcessAlive: () => false,
    })
    expect(lease.decision).toBe('granted')
    const oldLeaseBytes = readFileSync(leasePath(fixture.leaseDirectory, runId), 'utf8')
    const claimPath = join(
      fixture.leaseDirectory,
      'claims',
      `${oldIdentity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    )
    const oldClaimBytes = readFileSync(claimPath, 'utf8')

    const result = fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('CHILD_JOINED_RESOURCE_IDENTITY_CHANGED')
    expect(readFileSync(leasePath(fixture.leaseDirectory, runId), 'utf8')).toBe(oldLeaseBytes)
    expect(readFileSync(claimPath, 'utf8')).toBe(oldClaimBytes)
    expect(existsSync(fixture.bunCalls)).toBe(false)
    expect(existsSync(fixture.dockerCalls)).toBe(false)
    expect(readFileSync(fixture.otherCalls, 'utf8')).toBe('package-preflight\n')
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

test('an existing exact project object is refused before ownership records, provisioning or cleanup', () => {
  const fixture = createRefusalFixture({ existingResource: 'container' })
  try {
    const result = fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('CHILD_JOINED_EXISTING_PROJECT_REFUSED')
    expect(existsSync(fixture.leaseDirectory)).toBe(false)
    expect(existsSync(fixture.bunCalls)).toBe(false)
    expect(existsSync(fixture.otherCalls)).toBe(true)
    expect(readFileSync(fixture.otherCalls, 'utf8')).toBe('package-preflight\n')
    const dockerCalls = readFileSync(fixture.dockerCalls, 'utf8')
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as string[])
    expect(dockerCalls.some((args) => args[0] === 'compose' && args.includes('up'))).toBe(false)
    expect(dockerCalls.some((args) => args.includes('rm'))).toBe(false)
    expect(dockerCalls.some((args) => args[0] === 'info')).toBe(false)
    expect(dockerCalls.some((args) => args[0] === 'ps' && args.includes('--all'))).toBe(true)
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

test('a stale lease and claim injected after fresh prechecks are refused without adopting or cleaning them', () => {
  const runId = 'interleaved-child-run'
  const fixture = createRefusalFixture({ runId, port: '44974' })
  try {
    const stale = seedStaleLease(fixture.directory, fixture.leaseDirectory, runId, '44973', true)
    fixture.setInjection({
      leaseDirectory: fixture.leaseDirectory,
      leasePath: stale.leasePath,
      leaseBytes: stale.leaseBytes,
      claimDirectory: stale.claimDirectory,
      claimPath: stale.claimPath,
      claimBytes: stale.claimBytes,
      existingResource: 'container',
    })
    const expectedClaimPath = join(
      fixture.leaseDirectory,
      'claims',
      `${resourceIdentity({ mode: 'disposable', runToken: runTokenFor(runId), port: '44974' }).label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    )

    const result = fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('fresh-resource-required')
    expect(readFileSync(stale.leasePath, 'utf8')).toBe(stale.leaseBytes)
    expect(readFileSync(stale.claimPath, 'utf8')).toBe(stale.claimBytes)
    expect(expectedClaimPath).toBe(stale.claimPath)
    expect(readFileSync(expectedClaimPath, 'utf8')).toBe(stale.claimBytes)
    expect(existsSync(fixture.bunCalls)).toBe(false)
    expect(readFileSync(fixture.otherCalls, 'utf8')).toBe('package-preflight\n')
    const dockerCalls = readFileSync(fixture.dockerCalls, 'utf8')
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as string[])
    expect(dockerCalls).toHaveLength(7)
    expect(dockerCalls.at(-1)).toEqual(['info', '--format', '{{.DockerRootDir}}'])
    expect(dockerCalls.slice(0, 6).every((args) => args.includes('--filter'))).toBe(true)
    expect(dockerCalls.some((args) => args.includes('rm') || args.includes('up'))).toBe(false)
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

test('a lease injected after the shared claim is checked refuses and releases only the candidate claim', () => {
  const runId = 'interleaved-lease-only-child-run'
  const fixture = createRefusalFixture({ runId, port: '44974' })
  try {
    const stale = seedStaleLease(fixture.directory, fixture.leaseDirectory, runId, '44973', false)
    fixture.setInjection({
      leaseDirectory: fixture.leaseDirectory,
      leasePath: stale.leasePath,
      leaseBytes: stale.leaseBytes,
      existingResource: 'container',
    })
    const candidateIdentity = resourceIdentity({
      mode: 'disposable',
      runToken: runTokenFor(runId),
      port: '44974',
    })
    const candidateClaimPath = join(
      fixture.leaseDirectory,
      'claims',
      `${candidateIdentity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    )

    const result = fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('fresh-resource-required')
    expect(readFileSync(stale.leasePath, 'utf8')).toBe(stale.leaseBytes)
    expect(existsSync(candidateClaimPath)).toBe(false)
    expect(existsSync(stale.claimPath)).toBe(false)
    expect(existsSync(fixture.bunCalls)).toBe(false)
    expect(readFileSync(fixture.otherCalls, 'utf8')).toBe('package-preflight\n')
    const dockerCalls = readFileSync(fixture.dockerCalls, 'utf8')
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as string[])
    expect(dockerCalls).toHaveLength(7)
    expect(dockerCalls.at(-1)).toEqual(['info', '--format', '{{.DockerRootDir}}'])
    expect(dockerCalls.slice(0, 6).every((args) => args.includes('--filter'))).toBe(true)
    expect(dockerCalls.some((args) => args.includes('rm') || args.includes('up'))).toBe(false)
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

test('a project appearing during build is refused before DB checks and retained without Docker removal', () => {
  const fixture = createRefusalFixture({ injectAt: 'bun-build' })
  try {
    fixture.setInjection({ existingResource: 'container' })
    const result = fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('CHILD_JOINED_EXISTING_PROJECT_REFUSED')
    expect(readFileSync(fixture.otherCalls, 'utf8')).toBe('package-preflight\n')
    const bunCalls = readFileSync(fixture.bunCalls, 'utf8').trim().split('\n')
    expect(bunCalls).toHaveLength(5)
    expect(bunCalls.every((call) => call.startsWith('run --cwd ') && call.endsWith(' build'))).toBe(
      true
    )

    const leaseFiles = readdirSync(fixture.leaseDirectory).filter((name) => name.endsWith('.json'))
    expect(leaseFiles).toHaveLength(1)
    const lease = JSON.parse(readFileSync(join(fixture.leaseDirectory, leaseFiles[0]), 'utf8'))
    expect(lease.state).toBe('released')
    expect(lease.cleanup).toMatchObject({
      decision: 'retain',
      reason: 'child-project-not-started-by-this-run',
      removed: [],
      errors: [],
    })
    const claimPath = join(
      fixture.leaseDirectory,
      'claims',
      `${lease.identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
    )
    expect(existsSync(claimPath)).toBe(false)

    const dockerCalls = readFileSync(fixture.dockerCalls, 'utf8')
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as string[])
    expect(dockerCalls.some((args) => args[0] === 'info')).toBe(true)
    expect(dockerCalls.filter((args) => args.includes('--filter'))).toHaveLength(7)
    expect(
      dockerCalls.some(
        (args) => args.includes('up') || args.includes('rm') || args.includes('stop')
      )
    ).toBe(false)
    const state = JSON.parse(readFileSync(join(fixture.directory, 'docker-state.json'), 'utf8'))
    expect(state).toMatchObject({ injected: true, injectedResource: 'container' })
    expect(state.removedContainers).toEqual([])
    expect(state.removedVolumes).toEqual([])
    expect(state.removedNetworks).toEqual([])
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

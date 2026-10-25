import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  claimResource,
  claimSharedResource,
  currentOwner,
  deriveDisposablePort,
  leasePath,
  releaseSharedResource,
  resourceIdentity,
  runTokenFor,
  writeLease,
} from './integration-resource-lease.mjs'
import {
  assertFreshChildJoinedResource,
  assertOwnedChildJoinedTarget,
  childJoinedLeaseEnvironment,
} from './pi-child-joined-target.mjs'

const directories: string[] = []
const runDatabaseUrl = (port: string) =>
  `postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:${port}/agent_hq?sslmode=disable`

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function ownedTarget() {
  const directory = mkdtempSync(join(tmpdir(), 'pi-child-joined-target-'))
  directories.push(directory)
  const runId = `pi-child-target-${randomUUID()}`
  const runToken = runTokenFor(runId)
  const port = deriveDisposablePort(runToken)
  const identity = resourceIdentity({ mode: 'disposable', runToken, port })
  const owner = currentOwner(process.pid)
  const shared = claimSharedResource({
    directory,
    resourceKey: identity.label,
    runId,
    identity,
    owner,
  })
  if (shared.decision !== 'granted' || !shared.claim)
    throw new Error('TEST_SHARED_CLAIM_SETUP_FAILED')
  const leaseResult = claimResource({ directory, runId, mode: 'disposable', identity, owner })
  if (leaseResult.decision !== 'granted') throw new Error('TEST_LEASE_SETUP_FAILED')
  const lease = leaseResult.lease
  const environment = {
    ...childJoinedLeaseEnvironment({ directory, lease, claim: shared.claim }),
    DATABASE_URL: runDatabaseUrl(identity.port),
  }
  return {
    directory,
    runId,
    runToken,
    port: identity.port,
    identity,
    owner,
    lease,
    claim: shared.claim,
    environment,
  }
}

function assertRefused(code: string, run: () => unknown) {
  expect(run).toThrow(code)
}

test('accepts only the active local disposable lease and matching resource claim', () => {
  const target = ownedTarget()
  expect(
    Object.keys(
      childJoinedLeaseEnvironment({
        directory: target.directory,
        lease: target.lease,
        claim: target.claim,
      })
    )
  ).toEqual(['ADEA_PI_CHILD_JOINED_LEASE'])
  expect(() =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  ).not.toThrow()
})

test('rejects missing, malformed, unknown and caller-owned lease descriptors', () => {
  const target = ownedTarget()
  assertRefused('CHILD_JOINED_LEASE_PROOF_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: { ...target.environment, ADEA_PI_CHILD_JOINED_LEASE: undefined },
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
  assertRefused('CHILD_JOINED_LEASE_PROOF_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: { ...target.environment, ADEA_PI_CHILD_JOINED_LEASE: '{' },
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
  const malformedToken = JSON.parse(target.environment.ADEA_PI_CHILD_JOINED_LEASE)
  assertRefused('CHILD_JOINED_LEASE_PROOF_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: {
        ...target.environment,
        ADEA_PI_CHILD_JOINED_LEASE: JSON.stringify({ ...malformedToken, token: 'not-a-uuid' }),
      },
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
  const unknown = JSON.parse(target.environment.ADEA_PI_CHILD_JOINED_LEASE)
  assertRefused('CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: {
        ...target.environment,
        ADEA_PI_CHILD_JOINED_LEASE: JSON.stringify({ ...unknown, runId: `${target.runId}-other` }),
      },
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  const callerLease = {
    ...target.lease,
    mode: 'caller',
    identity: { ...target.identity, mode: 'caller' },
  }
  writeLease(target.directory, callerLease)
  assertRefused('CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
})

test('rejects reusable, foreign, settled, stale and malformed lease ownership', () => {
  const target = ownedTarget()
  writeLease(target.directory, { ...target.lease, mode: 'reusable' })
  assertRefused('CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  writeLease(target.directory, {
    ...target.lease,
    identity: { ...target.identity, project: `${target.identity.project}-foreign` },
  })
  assertRefused('CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  writeLease(target.directory, {
    ...target.lease,
    identity: { ...target.identity, port: '55432' },
  })
  assertRefused('CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  writeLease(target.directory, {
    ...target.lease,
    state: 'released',
    cleanup: { state: 'complete' },
  })
  assertRefused('CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  writeLease(target.directory, {
    ...target.lease,
    owner: { ...target.lease.owner, pid: process.pid + 1 },
  })
  assertRefused('CHILD_JOINED_RUNNER_OWNER_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  writeFileSync(leasePath(target.directory, target.runId), '{')
  assertRefused('CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
})

test('rejects foreign parent pid and host even when the on-disk lease is otherwise valid', () => {
  const target = ownedTarget()
  assertRefused('CHILD_JOINED_RUNNER_OWNER_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid + 1,
      localHostname: hostname(),
    })
  )
  assertRefused('CHILD_JOINED_RUNNER_OWNER_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: `${hostname()}-other`,
    })
  )
})

test('rejects a missing, mismatched or foreign shared-resource claim and token', () => {
  const target = ownedTarget()
  releaseSharedResource({
    directory: target.directory,
    resourceKey: target.identity.label,
    runId: target.runId,
    identity: target.identity,
    token: target.claim.token,
  })
  assertRefused('CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )

  const claimed = ownedTarget()
  const descriptor = JSON.parse(claimed.environment.ADEA_PI_CHILD_JOINED_LEASE)
  assertRefused('CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: {
        ...claimed.environment,
        ADEA_PI_CHILD_JOINED_LEASE: JSON.stringify({ ...descriptor, token: randomUUID() }),
      },
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
  const claimPath = join(
    claimed.directory,
    'claims',
    `${claimed.identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
  )
  const savedClaim = JSON.parse(readFileSync(claimPath, 'utf8'))
  writeFileSync(claimPath, JSON.stringify({ ...savedClaim, runId: `${claimed.runId}-foreign` }))
  assertRefused('CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: claimed.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
})

test('requires the exact loopback application-role URL from the claimed disposable identity', () => {
  const target = ownedTarget()
  for (const DATABASE_URL of [
    `postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55432/agent_hq?sslmode=disable`,
    `postgresql://agent_hq_local_app:agent_hq_local_app@localhost:${target.port}/agent_hq?sslmode=disable`,
    `postgresql://agent_hq_local_migration:agent_hq_local_migration@127.0.0.1:${target.port}/agent_hq?sslmode=disable`,
    `postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:${target.port}/other?sslmode=disable`,
  ]) {
    assertRefused('CHILD_JOINED_DATABASE_TARGET_MISMATCH', () =>
      assertOwnedChildJoinedTarget({
        environment: { ...target.environment, DATABASE_URL },
        parentPid: process.pid,
        localHostname: hostname(),
      })
    )
  }
})

test('binds the embedded lease and claim run id to the descriptor file identity', () => {
  const target = ownedTarget()
  const changedRunId = `${target.runId}-other`
  writeFileSync(
    leasePath(target.directory, target.runId),
    JSON.stringify({ ...target.lease, runId: changedRunId })
  )
  const claimPath = join(
    target.directory,
    'claims',
    `${target.identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
  )
  writeFileSync(claimPath, JSON.stringify({ ...target.claim, runId: changedRunId }))
  assertRefused('CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH', () =>
    assertOwnedChildJoinedTarget({
      environment: target.environment,
      parentPid: process.pid,
      localHostname: hostname(),
    })
  )
})

test('fresh child runs refuse prior ownership before changing a stale same-ID port', () => {
  const target = ownedTarget()
  const oldIdentity = { ...target.identity, port: '44973' }
  const oldOwner = { ...target.owner, pid: 2147483647 }
  const leaseFile = leasePath(target.directory, target.runId)
  const claimFile = join(
    target.directory,
    'claims',
    `${target.identity.label.replace(/[^A-Za-z0-9._-]+/g, '-')}.claim`
  )
  writeFileSync(
    leaseFile,
    JSON.stringify({ ...target.lease, identity: oldIdentity, owner: oldOwner })
  )
  writeFileSync(
    claimFile,
    JSON.stringify({ ...target.claim, identity: oldIdentity, owner: oldOwner })
  )
  const leaseBytes = readFileSync(leaseFile, 'utf8')
  const claimBytes = readFileSync(claimFile, 'utf8')
  expect(() =>
    assertFreshChildJoinedResource({
      directory: target.directory,
      runId: target.runId,
      identity: { ...oldIdentity, port: '44974' },
    })
  ).toThrow('CHILD_JOINED_RESOURCE_IDENTITY_CHANGED')
  expect(readFileSync(leaseFile, 'utf8')).toBe(leaseBytes)
  expect(readFileSync(claimFile, 'utf8')).toBe(claimBytes)
  expect(() =>
    assertFreshChildJoinedResource({
      directory: target.directory,
      runId: target.runId,
      identity: oldIdentity,
    })
  ).toThrow('CHILD_JOINED_NEW_RUN_REQUIRED')
})

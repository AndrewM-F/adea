import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import { isAbsolute } from 'node:path'
import {
  CLAIM_VERSION,
  isValidToken,
  readLease,
  readSharedResourceClaim,
  resourceIdentity,
  runTokenFor,
} from './integration-resource-lease.mjs'

/** Pass only the runner's existing ownership witness, never database credentials. */
export function childJoinedLeaseEnvironment({ directory, lease, claim }) {
  assert.ok(
    isAbsolute(directory) &&
      lease?.mode === 'disposable' &&
      lease.state === 'claimed' &&
      isValidToken(claim?.token),
    'CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED'
  )
  return {
    ADEA_PI_CHILD_JOINED_LEASE: JSON.stringify({
      directory,
      runId: lease.runId,
      token: claim.token,
    }),
  }
}

/** Read-only early diagnostic; fresh-only claim operations perform atomic admission. */
export function assertFreshChildJoinedResource({ directory, runId, identity }) {
  let lease
  let claim
  try {
    lease = readLease(directory, runId)
    claim = readSharedResourceClaim(directory, identity.label)
  } catch {
    throw new Error('CHILD_JOINED_RESOURCE_OWNERSHIP_UNCERTAIN')
  }
  for (const previous of [lease, claim]) {
    if (previous === null) continue
    assert.deepEqual(previous.identity, identity, 'CHILD_JOINED_RESOURCE_IDENTITY_CHANGED')
    throw new Error('CHILD_JOINED_NEW_RUN_REQUIRED')
  }
}

/** A loopback address alone is not permission to use somebody else's database. */
export function assertOwnedChildJoinedTarget({
  environment = process.env,
  parentPid = process.ppid,
  localHostname = hostname(),
} = {}) {
  let proof
  try {
    proof = JSON.parse(environment.ADEA_PI_CHILD_JOINED_LEASE)
  } catch {
    /* refused below */
  }
  assert.ok(
    proof &&
      typeof proof.directory === 'string' &&
      isAbsolute(proof.directory) &&
      typeof proof.runId === 'string' &&
      /^[A-Za-z0-9._-]+$/.test(proof.runId) &&
      isValidToken(proof.token),
    'CHILD_JOINED_LEASE_PROOF_REQUIRED'
  )
  let lease
  try {
    lease = readLease(proof.directory, proof.runId)
  } catch {
    /* refused below */
  }
  assert.ok(
    lease?.state === 'claimed' && lease.mode === 'disposable',
    'CHILD_JOINED_ACTIVE_DISPOSABLE_LEASE_REQUIRED'
  )
  assert.equal(lease.runId, proof.runId, 'CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH')
  assert.ok(
    lease.owner?.pid === parentPid && lease.owner?.hostname === localHostname,
    'CHILD_JOINED_RUNNER_OWNER_MISMATCH'
  )
  const port = lease.identity.port
  assert.ok(
    typeof port === 'string' &&
      /^[1-9]\d{0,4}$/.test(port) &&
      Number(port) <= 65535 &&
      port !== '55432',
    'CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH'
  )
  const expected = resourceIdentity({
    mode: 'disposable',
    runToken: runTokenFor(proof.runId),
    port,
  })
  assert.deepEqual(lease.identity, expected, 'CHILD_JOINED_RESOURCE_IDENTITY_MISMATCH')
  let claim
  try {
    claim = readSharedResourceClaim(proof.directory, expected.label)
  } catch {
    /* refused below */
  }
  assert.ok(
    claim &&
      claim.version === CLAIM_VERSION &&
      claim.runId === lease.runId &&
      claim.resourceKey === expected.label &&
      isValidToken(claim.token) &&
      claim.token === proof.token,
    'CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH'
  )
  assert.deepEqual(claim.owner, lease.owner, 'CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH')
  assert.deepEqual(claim.identity, expected, 'CHILD_JOINED_EXCLUSIVE_CLAIM_MISMATCH')
  assert.equal(
    environment.DATABASE_URL,
    `postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:${port}/${expected.database}?sslmode=disable`,
    'CHILD_JOINED_DATABASE_TARGET_MISMATCH'
  )
  return { lease, identity: lease.identity }
}

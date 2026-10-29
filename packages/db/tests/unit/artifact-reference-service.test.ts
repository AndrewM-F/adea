import { expect, test } from 'bun:test'
import type {
  ArtifactReferenceEvidence,
  ArtifactReferenceGrantState,
  ArtifactReferenceTarget,
} from '@adea-ai/types'
import type { AgentHqDatabase } from '../../src/connection'
import {
  retrieveArtifactReferenceWithReaders as retrieveArtifactReference,
  publishArtifactReferenceWithReaders,
} from '../../src/artifact-reference-service-core'

const target: ArtifactReferenceTarget = {
  artifactId: 'artifact',
  audienceWorkspaceId: 'destination',
  checksumSha256: 'a'.repeat(64),
  sourceWorkspaceId: 'source',
  version: 1,
}
const state: ArtifactReferenceGrantState = {
  artifactId: 'artifact',
  audienceWorkspaceIds: ['destination'],
  checksumSha256: 'a'.repeat(64),
  expiresAt: null,
  grantId: 'grant',
  revoked: false,
  revision: 1,
  sourceWorkspaceId: 'source',
  version: 1,
}
const evidence: ArtifactReferenceEvidence = {
  availability: 'available',
  checksumSha256: 'a'.repeat(64),
  deletionState: 'active',
  id: 'artifact',
  sensitivity: 'workspace',
  version: 1,
  workspaceId: 'source',
}
const database = {} as AgentHqDatabase
const now = () => '2026-10-08T12:00:00.000Z'
const request = {
  grant: { grantId: 'grant', revision: 1 },
  requestingWorkspaceId: 'destination',
  target,
}
const denied = { action: 'deny', ok: false, reason: 'audience_not_authorized', stage: 'retrieval' }

test('unauthorized references never read source evidence and return the same denial', async () => {
  for (const candidate of [
    null,
    { ...state, revoked: true },
    { ...state, revision: 2 },
    { ...state, artifactId: 'other' },
    { ...state, sourceWorkspaceId: 'other' },
    { ...state, audienceWorkspaceIds: ['other'] },
    { ...state, expiresAt: '2026-10-08T12:00:00.000Z' },
  ]) {
    let evidenceReads = 0
    const result = await retrieveArtifactReference(database, request, now, {
      grant: async () => candidate,
      evidence: async () => {
        evidenceReads++
        return evidence
      },
    })
    expect(result).toEqual({ decision: denied, evidence: null })
    expect(evidenceReads).toBe(0)
  }
  let evidenceReads = 0
  const result = await retrieveArtifactReference(
    database,
    { ...request, requestingWorkspaceId: 'other' },
    now,
    {
      grant: async () => state,
      evidence: async () => {
        evidenceReads++
        return evidence
      },
    }
  )
  expect(result.decision).toEqual(denied)
  expect(evidenceReads).toBe(0)
})

test('a live bound grant permits diagnostics and revocation during the read withholds evidence', async () => {
  for (const [facts, reason] of [
    [{ ...evidence, version: 2 }, 'stale_version'],
    [{ ...evidence, checksumSha256: 'b'.repeat(64) }, 'digest_mismatch'],
  ] as const) {
    const result = await retrieveArtifactReference(database, request, now, {
      grant: async () => state,
      evidence: async () => facts,
    })
    expect(result.decision).toMatchObject({ action: 'deny', reason })
  }
  let reads = 0
  const result = await retrieveArtifactReference(database, request, now, {
    grant: async () => (++reads === 1 ? state : { ...state, revoked: true }),
    evidence: async () => evidence,
  })
  expect(result).toEqual({ decision: denied, evidence: null })
})

test('a live exact grant delivers and expiry during the evidence read fails closed', async () => {
  let reads = 0
  const live = await retrieveArtifactReference(database, request, now, {
    grant: async () => {
      reads++
      return state
    },
    evidence: async () => evidence,
  })
  expect(reads).toBe(2)
  expect(live.decision).toEqual({ action: 'deliver', ok: true, stage: 'retrieval', target })
  let ticks = 0
  const expired = await retrieveArtifactReference(
    database,
    request,
    () => (++ticks === 1 ? '2026-10-08T11:59:00.000Z' : '2026-10-08T12:00:00.000Z'),
    {
      grant: async () => ({ ...state, expiresAt: '2026-10-08T12:00:00.000Z' }),
      evidence: async () => evidence,
    }
  )
  expect(expired).toEqual({ decision: denied, evidence: null })
})

test('publication holds missing evidence and uses the registered grant', async () => {
  for (const registration of [state, null]) {
    const result = await publishArtifactReferenceWithReaders(
      database,
      request,
      { userId: 'user' } as never,
      now,
      {
        grant: async () => registration,
        evidence: async () => null,
      }
    )
    expect(result.decision).toMatchObject({ action: 'hold', reason: 'evidence_unavailable' })
  }
})

test('a grant revoked while the artifact and grant locks are awaited does not read evidence', async () => {
  let reads = 0
  let evidenceReads = 0
  let locks = 0
  const result = await retrieveArtifactReference(database, request, now, {
    grant: async () => (++reads === 1 ? state : { ...state, revoked: true }),
    lock: async () => {
      locks++
    },
    evidence: async () => {
      evidenceReads++
      return evidence
    },
  })
  expect(result).toEqual({ decision: denied, evidence: null })
  expect({ reads, locks, evidenceReads }).toEqual({ reads: 2, locks: 1, evidenceReads: 0 })
})

test('a live grant is rechecked after the lock and before evidence is read', async () => {
  const steps: string[] = []
  const result = await retrieveArtifactReference(database, request, now, {
    grant: async () => {
      steps.push('grant')
      return state
    },
    lock: async () => {
      steps.push('lock')
    },
    evidence: async () => {
      steps.push('evidence')
      return evidence
    },
  })
  expect(result.decision).toEqual({ action: 'deliver', ok: true, stage: 'retrieval', target })
  expect(steps).toEqual(['grant', 'lock', 'grant', 'evidence', 'grant'])
})

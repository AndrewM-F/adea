import { expect, test } from 'bun:test'
import type { AgentHqDatabase } from '../../src/connection'
import {
  ArtifactReferenceGrantError,
  currentGrantStateOf,
  lockArtifactReferenceGrantsForRead,
  readCurrentArtifactReferenceGrant,
  registerArtifactReferenceGrant,
  regrantArtifactReferenceGrant,
  revokeArtifactReferenceGrant,
  withArtifactReferenceGrantLocks,
} from '../../src/artifact-reference-grants'

const source = '11111111-1111-4111-8111-111111111111'
const audience = '22222222-2222-4222-8222-222222222222'
const artifactId = '33333333-3333-4333-8333-333333333333'
const input = {
  artifactId,
  audienceWorkspaceId: audience,
  checksumSha256: 'a'.repeat(64),
  expiresAt: null,
  grantId: 'grant',
  version: 1,
}
const row = { ...input, sourceWorkspaceId: source, id: 'row', revision: 1, revokedAt: null }
const artifact = {
  id: artifactId,
  version: 1,
  checksumSha256: input.checksumSha256,
  deletionState: 'active',
  availability: 'available',
}
const principal = { userId: 'user' } as never

// Script only database responses; the production grant decisions and query construction run unchanged.
function db(responses: unknown[][], operations?: string[]): AgentHqDatabase {
  const queue = [...responses]
  const query = () => {
    const result = queue.shift()
    if (!result) throw new Error('unexpected database query')
    const chain = Promise.resolve(result) as Promise<unknown[]> & Record<string, unknown>
    for (const name of [
      'from',
      'where',
      'limit',
      'for',
      'orderBy',
      'innerJoin',
      'leftJoin',
      'values',
      'onConflictDoNothing',
      'set',
      'returning',
    ])
      chain[name] = () => chain
    return chain
  }
  const handle = {
    select: () => {
      operations?.push('select')
      return query()
    },
    insert: () => {
      operations?.push('insert')
      return query()
    },
    update: () => {
      operations?.push('update')
      return query()
    },
    transaction: async (callback: (tx: unknown) => unknown) => callback(handle),
  }
  return handle as unknown as AgentHqDatabase
}
const valid = [[artifact], [], [{ role: 'owner', deletedAt: null }], [{ id: audience }], [], [], []]

test('grant registration checks current issuer, target, replay and retention before writing', async () => {
  const created = await registerArtifactReferenceGrant(
    db([...valid, [row]]),
    source,
    principal,
    input
  )
  expect(created.outcome).toBe('registered')
  const existing = await registerArtifactReferenceGrant(
    db([[artifact], [row], ...valid.slice(2)]),
    source,
    principal,
    input
  )
  expect(existing.outcome).toBe('existing')
  const cases = [
    {
      responses: [[artifact], [row], ...valid.slice(2)],
      value: { ...input, version: 2 },
      code: 'grant_target_divergence',
      reads: 4,
    },
    {
      responses: [[artifact], [{ ...row, revokedAt: new Date() }], ...valid.slice(2)],
      value: input,
      code: 'grant_revoked_retry',
      reads: 7,
    },
    { responses: [], value: { ...input, grantId: '' }, code: 'grant_identity_invalid', reads: 0 },
    {
      responses: [[artifact], [], [{ role: 'member', deletedAt: null }]],
      value: input,
      code: 'grant_issuer_unauthorized',
      reads: 3,
    },
    {
      responses: [
        [artifact],
        [],
        [{ role: 'owner', deletedAt: null }],
        [{ id: audience }],
        [{ id: 'fence' }],
      ],
      value: input,
      code: 'grant_artifact_retention_fenced',
      reads: 5,
    },
  ] as const
  for (const entry of cases) {
    const operations: string[] = []
    const error = await registerArtifactReferenceGrant(
      db([...entry.responses], operations),
      source,
      principal,
      entry.value
    ).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ArtifactReferenceGrantError)
    expect(error).toMatchObject({ code: entry.code })
    expect(operations).toEqual(Array(entry.reads).fill('select'))
  }
})

test('grant revocation and revision checks do not revive stale authority', async () => {
  expect(
    await readCurrentArtifactReferenceGrant(db([[row]]), { grantId: 'grant', revision: 1 })
  ).toMatchObject({ revoked: false, revision: 1 })
  expect(
    await readCurrentArtifactReferenceGrant(db([[row]]), { grantId: 'grant', revision: 2 })
  ).toBeNull()
  expect(await readCurrentArtifactReferenceGrant(db([]), { grantId: '', revision: 1 })).toBeNull()
  expect(currentGrantStateOf(row as never, 2)).toBeNull()
  expect(
    await revokeArtifactReferenceGrant(
      db([[row], [{ id: 'member' }], [{ ...row, revokedAt: new Date() }]]),
      source,
      principal,
      'grant'
    )
  ).toMatchObject({ revoked: true })
  expect(await revokeArtifactReferenceGrant(db([[]]), source, principal, 'grant')).toBeNull()
  const foreignOperations: string[] = []
  const foreignError = await revokeArtifactReferenceGrant(
    db([[row]], foreignOperations),
    '44444444-4444-4444-8444-444444444444',
    principal,
    'grant'
  ).catch((failure: unknown) => failure)
  expect(foreignError).toBeInstanceOf(ArtifactReferenceGrantError)
  expect(foreignError).toMatchObject({ code: 'grant_unavailable' })
  expect(foreignOperations).toEqual(['select'])
  const revived = await regrantArtifactReferenceGrant(
    db([
      [artifact],
      [{ ...row, revokedAt: new Date() }],
      ...valid.slice(2),
      [{ ...row, revision: 2 }],
    ]),
    source,
    principal,
    input,
    1
  )
  expect(revived.state.revision).toBe(2)
  const staleOperations: string[] = []
  const staleError = await regrantArtifactReferenceGrant(
    db([[artifact], [row]], staleOperations),
    source,
    principal,
    input,
    2
  ).catch((failure: unknown) => failure)
  expect(staleError).toBeInstanceOf(ArtifactReferenceGrantError)
  expect(staleError).toMatchObject({ code: 'grant_revision_conflict' })
  expect(staleOperations).toEqual(['select', 'select'])
  expect(
    await withArtifactReferenceGrantLocks(
      db([[artifact], [row]]),
      { sourceWorkspaceId: source, artifactId, grantId: 'grant', revision: 2 },
      async (_tx, grant) => grant
    )
  ).toBeNull()
  expect(
    (
      await lockArtifactReferenceGrantsForRead(db([[], [row]]) as never, [
        { artifactId, grantId: 'grant' },
      ])
    ).get('grant')
  ).toEqual(row)
  expect((await lockArtifactReferenceGrantsForRead(db([]) as never, [])).size).toBe(0)
})

import { afterEach, describe, expect, test } from 'bun:test'

import type { UserPrincipalRef } from '@adea-ai/types'
import { getTableName, type Table } from 'drizzle-orm'

import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  digestInvitationToken,
  INVITATION_LIFETIME_MS,
  isInvitationToken,
  isWorkspaceInvitationRole,
  listWorkspaceInvitationsForUser,
  normalizeInvitationEmail,
  previewWorkspaceInvitation,
  revokeWorkspaceInvitation,
} from '../../src/workspace-invitations'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const PRINCIPAL: UserPrincipalRef = { kind: 'user', userId: USER_ID }
const NOW = new Date('2026-11-26T12:00:00.000Z')
const TOKEN = 'a'.repeat(43)

type Row = Record<string, unknown>

type Write = { kind: 'insert' | 'update'; table: string; value?: unknown }
const verifyFixtures: (() => void)[] = []
afterEach(() => {
  for (const verify of verifyFixtures.splice(0)) verify()
})
const eventWrites = (eventType: string, id: unknown, account?: string): Write[] => [
  { kind: 'insert', table: 'workspace_event_sequences' },
  {
    kind: 'insert',
    table: 'workspace_events',
    value: [
      {
        eventType,
        workspaceId: WORKSPACE_ID,
        payload: {
          actorUserId: USER_ID,
          invitationId: id,
          ...(account ? { userId: account } : {}),
        },
      },
    ],
  },
  {
    kind: 'insert',
    table: 'workspace_event_dispatches',
    value: [
      {
        eventId: 'event-1',
        workspaceId: WORKSPACE_ID,
        workspaceSequence: 1,
      },
    ],
  },
]

function chain(result: unknown, write?: Write) {
  const builder = Promise.resolve(result)
  for (const method of [
    'from',
    'where',
    'innerJoin',
    'leftJoin',
    'orderBy',
    'limit',
    'for',
    'values',
    'set',
    'onConflictDoUpdate',
    'onConflictDoNothing',
    'returning',
  ]) {
    Object.assign(builder, {
      [method]: (value: unknown) => {
        if (write && (method === 'values' || method === 'set')) write.value = value
        return builder
      },
    })
  }
  return builder
}

function fakeDatabase(
  answers: readonly unknown[],
  expectedWrites: readonly Write[] = [],
  expectedTransaction?: 'commit' | 'rollback'
) {
  let index = 0
  let overflow = 0
  const writes: Write[] = []
  const transactions: string[] = []
  const next = () => {
    if (index >= answers.length) {
      overflow++
      throw new Error('Unexpected database call')
    }
    return answers[index++]
  }
  const recordWrite = (kind: Write['kind'], table: Table) => {
    const write = { kind, table: getTableName(table) }
    writes.push(write)
    return chain(next(), write)
  }
  const database = {
    select: () => chain(next()),
    insert: (table: Table) => recordWrite('insert', table),
    update: (table: Table) => recordWrite('update', table),
  }
  const tx = async (callback: (connection: unknown) => Promise<unknown>) => {
    try {
      const value = await callback(database)
      transactions.push('commit')
      return value
    } catch (error) {
      transactions.push('rollback')
      throw error
    }
  }
  verifyFixtures.push(() => {
    expect(overflow).toBe(0)
    expect(index).toBe(answers.length)
    expect(writes.map(({ kind, table }) => ({ kind, table }))).toEqual(
      expectedWrites.map(({ kind, table }) => ({ kind, table }))
    )
    for (const [i, expected] of expectedWrites.entries()) {
      if (expected.value != null) expect(writes[i]?.value).toMatchObject(expected.value as object)
    }
    if (expectedTransaction) expect(transactions).toEqual([expectedTransaction])
  })
  return { ...database, transaction: tx } as never
}

function invitation(overrides: Row = {}): Row {
  return {
    acceptedAt: null,
    acceptedByUserId: null,
    createdAt: new Date('2026-11-20T09:00:00.000Z'),
    email: 'grace@example.com',
    expiresAt: new Date('2026-11-27T09:00:00.000Z'),
    id: '00000000-0000-4000-8000-0000000000b1',
    invitedByUserId: USER_ID,
    revokedAt: null,
    role: 'member',
    tokenDigest: digestInvitationToken(TOKEN),
    workspaceId: WORKSPACE_ID,
    ...overrides,
  }
}

describe('workspace invitation inputs', () => {
  test('normalizes an email and refuses anything that is not one', () => {
    expect(normalizeInvitationEmail('  Grace@Example.COM ')).toBe('grace@example.com')
    expect(normalizeInvitationEmail('a@')).toBeNull()
    expect(normalizeInvitationEmail(42)).toBeNull()
    expect(normalizeInvitationEmail('not an email')).toBeNull()
  })

  test('only admin and member roles, and a 43-character base64url token, are accepted', () => {
    expect(isWorkspaceInvitationRole('admin')).toBe(true)
    expect(isWorkspaceInvitationRole('member')).toBe(true)
    expect(isWorkspaceInvitationRole('owner')).toBe(false)
    expect(isInvitationToken(TOKEN)).toBe(true)
    expect(isInvitationToken('short')).toBe(false)
    expect(isInvitationToken(`${'a'.repeat(42)}!`)).toBe(false)
  })

  test('the stored digest is a sha-256 of the plaintext token', () => {
    expect(digestInvitationToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/)
    expect(digestInvitationToken(TOKEN)).not.toContain(TOKEN)
  })
})

describe('createWorkspaceInvitation', () => {
  test('replaces nothing, stores the invitation and appends the member-invited event', async () => {
    const created = invitation()
    const database = fakeDatabase(
      [
        [{ disabledAt: null }],
        [{ id: WORKSPACE_ID }],
        [{ role: 'owner', sortOrder: 0 }],
        [{ role: 'owner' }],
        [],
        [created],
        [{ lastSequence: 1 }],
        [{ id: 'event-1', occurredAt: NOW, workspaceSequence: 1 }],
        [],
      ],
      [
        {
          kind: 'update',
          table: 'workspace_invitations',
          value: { revokedAt: NOW, updatedAt: NOW },
        },
        {
          kind: 'insert',
          table: 'workspace_invitations',
          value: {
            email: 'grace@example.com',
            role: 'member',
            invitedByUserId: USER_ID,
            workspaceId: WORKSPACE_ID,
          },
        },
        ...eventWrites('workspace.member_invited', created.id),
      ],
      'commit'
    )

    const result = await createWorkspaceInvitation(
      database,
      WORKSPACE_ID,
      PRINCIPAL,
      { email: 'Grace@Example.com', role: 'member' },
      NOW
    )

    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(result.invitation).toMatchObject({
      createdAt: '2026-11-20T09:00:00.000Z',
      email: 'grace@example.com',
      expiresAt: created.expiresAt!.toISOString(),
      id: created.id,
      invitedByUserId: USER_ID,
      role: 'member',
      state: 'pending',
      workspaceId: WORKSPACE_ID,
    })
  })

  test('refuses an unusable email or role before touching storage', async () => {
    const database = fakeDatabase([])
    await expect(
      createWorkspaceInvitation(database, WORKSPACE_ID, PRINCIPAL, { email: 'bad', role: 'member' })
    ).rejects.toThrow('Invitation invalid')
    await expect(
      createWorkspaceInvitation(database, WORKSPACE_ID, PRINCIPAL, {
        email: 'grace@example.com',
        role: 'owner' as never,
      })
    ).rejects.toThrow('Invitation invalid')
  })

  test('a failed invitation insert rejects the transaction before publishing an event', async () => {
    const database = fakeDatabase(
      [
        [{ disabledAt: null }],
        [{ id: WORKSPACE_ID }],
        [{ role: 'owner', sortOrder: 0 }],
        [{ role: 'owner' }],
        [],
        [],
      ],
      [
        { kind: 'update', table: 'workspace_invitations' },
        { kind: 'insert', table: 'workspace_invitations' },
      ],
      'rollback'
    )
    await expect(
      createWorkspaceInvitation(
        database,
        WORKSPACE_ID,
        PRINCIPAL,
        { email: 'grace@example.com', role: 'member' },
        NOW
      )
    ).rejects.toThrow('Invitation creation failed')
  })
})

describe('listWorkspaceInvitationsForUser', () => {
  test('lists the workspace invitations for a manager and derives each state', async () => {
    const database = fakeDatabase([
      [{ role: 'admin' }],
      [
        invitation(),
        invitation({
          acceptedAt: new Date('2026-11-21T09:00:00.000Z'),
          id: '00000000-0000-4000-8000-0000000000b2',
        }),
        invitation({
          id: '00000000-0000-4000-8000-0000000000b3',
          revokedAt: new Date('2026-11-22T09:00:00.000Z'),
        }),
        invitation({
          expiresAt: new Date('2026-11-25T09:00:00.000Z'),
          id: '00000000-0000-4000-8000-0000000000b4',
        }),
      ],
    ])

    const invitations = await listWorkspaceInvitationsForUser(
      database,
      WORKSPACE_ID,
      PRINCIPAL,
      NOW
    )

    expect(invitations.map((entry) => entry.state)).toEqual([
      'pending',
      'accepted',
      'revoked',
      'expired',
    ])
    expect(invitations[1]).toMatchObject({ acceptedAt: '2026-11-21T09:00:00.000Z' })
    expect(invitations[2]).toMatchObject({ revokedAt: '2026-11-22T09:00:00.000Z' })
  })

  test('a member cannot list invitations', async () => {
    const database = fakeDatabase([[{ role: 'member' }]])
    await expect(
      listWorkspaceInvitationsForUser(database, WORKSPACE_ID, PRINCIPAL, NOW)
    ).rejects.toThrow('Invitation unavailable')
  })
})

describe('revokeWorkspaceInvitation', () => {
  test('an already-revoked invitation is returned unchanged', async () => {
    const revoked = invitation({ revokedAt: new Date('2026-11-22T09:00:00.000Z') })
    const database = fakeDatabase([[{ id: WORKSPACE_ID }], [{ role: 'owner' }], [revoked]])

    const result = await revokeWorkspaceInvitation(
      database,
      WORKSPACE_ID,
      revoked.id as string,
      PRINCIPAL,
      NOW
    )
    expect(result.state).toBe('revoked')
  })

  test('a pending invitation is revoked and the event is appended', async () => {
    const pending = invitation()
    const revoked = invitation({ revokedAt: NOW })
    const database = fakeDatabase(
      [
        [{ id: WORKSPACE_ID }],
        [{ role: 'owner' }],
        [pending],
        [revoked],
        [{ lastSequence: 1 }],
        [{ id: 'event-1', occurredAt: NOW, workspaceSequence: 1 }],
        [],
      ],
      [
        {
          kind: 'update',
          table: 'workspace_invitations',
          value: { revokedAt: NOW, updatedAt: NOW },
        },
        ...eventWrites('workspace.invitation_revoked', pending.id),
      ],
      'commit'
    )

    const result = await revokeWorkspaceInvitation(
      database,
      WORKSPACE_ID,
      pending.id as string,
      PRINCIPAL,
      NOW
    )
    expect(result).toMatchObject({
      id: pending.id,
      revokedAt: NOW.toISOString(),
      state: 'revoked',
    })
  })

  test('an unknown or already-accepted invitation is refused', async () => {
    await expect(
      revokeWorkspaceInvitation(
        fakeDatabase([[{ id: WORKSPACE_ID }], [{ role: 'owner' }], []]),
        WORKSPACE_ID,
        'missing',
        PRINCIPAL,
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')

    await expect(
      revokeWorkspaceInvitation(
        fakeDatabase([
          [{ id: WORKSPACE_ID }],
          [{ role: 'owner' }],
          [invitation({ acceptedAt: NOW })],
        ]),
        WORKSPACE_ID,
        'accepted',
        PRINCIPAL,
        NOW
      )
    ).rejects.toThrow('Invitation already accepted')
  })
})

describe('previewWorkspaceInvitation', () => {
  test('an invitee sees the workspace, owner, member count, and role', async () => {
    const database = fakeDatabase([
      [invitation()],
      [],
      [{ name: 'Acme', ownerName: '  Ada  ' }],
      [{ count: 2 }],
    ])

    const preview = await previewWorkspaceInvitation(
      database,
      PRINCIPAL,
      { email: 'grace@example.com', token: TOKEN },
      NOW
    )

    expect(preview).toEqual({
      alreadyMember: false,
      expiresAt: '2026-11-27T09:00:00.000Z',
      memberCount: 2,
      ownerName: 'Ada',
      role: 'member',
      workspaceName: 'Acme',
    })
  })

  test('an existing member keeps their current role and is already in', async () => {
    const database = fakeDatabase([
      [invitation({ role: 'admin' })],
      [{ role: 'member' }],
      [{ name: 'Acme', ownerName: null }],
      [{ count: 2 }],
    ])

    const preview = await previewWorkspaceInvitation(
      database,
      PRINCIPAL,
      { email: 'grace@example.com', token: TOKEN },
      NOW
    )

    expect(preview).toMatchObject({ alreadyMember: true, ownerName: null, role: 'member' })
  })

  test('a used token only previews for the account that used it', async () => {
    await expect(
      previewWorkspaceInvitation(
        fakeDatabase([
          [
            invitation({
              acceptedAt: NOW,
              acceptedByUserId: '00000000-0000-4000-8000-0000000000a2',
            }),
          ],
        ]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')

    await expect(
      previewWorkspaceInvitation(
        fakeDatabase([[invitation({ acceptedAt: NOW, acceptedByUserId: USER_ID })], []]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')
  })

  test.each([
    ['revoked with matching email', invitation({ revokedAt: NOW }), 'grace@example.com'],
    [
      'expired at the exact boundary with matching email',
      invitation({ expiresAt: NOW }),
      'grace@example.com',
    ],
    ['pending with mismatched email', invitation(), 'other@example.com'],
  ])('rejects a %s token without extra reads or writes', async (_case, row, email) => {
    await expect(
      previewWorkspaceInvitation(fakeDatabase([[row]]), PRINCIPAL, { email, token: TOKEN }, NOW)
    ).rejects.toThrow('Invitation unavailable')
  })

  test('rejects a pending token when the workspace is gone', async () => {
    await expect(
      previewWorkspaceInvitation(
        fakeDatabase([[invitation()], [], []]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')
  })

  test('an invalid token is refused without a read', async () => {
    await expect(
      previewWorkspaceInvitation(fakeDatabase([]), PRINCIPAL, { email: null, token: 'bad' }, NOW)
    ).rejects.toThrow('Invitation unavailable')
  })
})

describe('acceptWorkspaceInvitation', () => {
  test('a first acceptance joins the workspace and appends the member-joined event', async () => {
    const pending = invitation()
    const database = fakeDatabase(
      [
        [{ workspaceId: WORKSPACE_ID }],
        [{ disabledAt: null }],
        [{ deletedAt: null, id: WORKSPACE_ID }],
        [pending],
        [{ id: 'membership-1' }],
        [],
        [{ lastSequence: 1 }],
        [{ id: 'event-1', occurredAt: NOW, workspaceSequence: 1 }],
        [],
      ],
      [
        {
          kind: 'insert',
          table: 'workspace_memberships',
          value: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
        },
        {
          kind: 'update',
          table: 'workspace_invitations',
          value: { acceptedAt: NOW, acceptedByUserId: USER_ID, updatedAt: NOW },
        },
        ...eventWrites('workspace.member_joined', pending.id, USER_ID),
      ],
      'commit'
    )

    const result = await acceptWorkspaceInvitation(
      database,
      PRINCIPAL,
      { email: 'grace@example.com', token: TOKEN },
      NOW
    )
    expect(result).toEqual({ joined: true, workspaceId: WORKSPACE_ID })
  })

  test('replaying the same token is idempotent for the same account', async () => {
    const database = fakeDatabase([
      [{ workspaceId: WORKSPACE_ID }],
      [{ disabledAt: null }],
      [{ deletedAt: null, id: WORKSPACE_ID }],
      [invitation({ acceptedAt: NOW, acceptedByUserId: USER_ID })],
    ])

    await expect(
      acceptWorkspaceInvitation(
        database,
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).resolves.toEqual({ joined: false, workspaceId: WORKSPACE_ID })
  })

  test('another account, a dead token, or a deleted workspace is refused', async () => {
    await expect(
      acceptWorkspaceInvitation(
        fakeDatabase([
          [{ workspaceId: WORKSPACE_ID }],
          [{ disabledAt: null }],
          [{ deletedAt: null, id: WORKSPACE_ID }],
          [invitation({ acceptedAt: NOW, acceptedByUserId: 'other' })],
        ]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')

    for (const row of [
      invitation({ revokedAt: NOW }),
      invitation({ expiresAt: new Date('2026-11-25T09:00:00.000Z') }),
    ]) {
      await expect(
        acceptWorkspaceInvitation(
          fakeDatabase([
            [{ workspaceId: WORKSPACE_ID }],
            [{ disabledAt: null }],
            [{ deletedAt: null, id: WORKSPACE_ID }],
            [row],
          ]),
          PRINCIPAL,
          { email: 'grace@example.com', token: TOKEN },
          NOW
        )
      ).rejects.toThrow('Invitation unavailable')
    }

    await expect(
      acceptWorkspaceInvitation(
        fakeDatabase([
          [{ workspaceId: WORKSPACE_ID }],
          [{ disabledAt: null }],
          [{ deletedAt: NOW, id: WORKSPACE_ID }],
          [invitation()],
        ]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')
  })

  test('an unknown token is refused before a workspace lock', async () => {
    await expect(
      acceptWorkspaceInvitation(
        fakeDatabase([[]]),
        PRINCIPAL,
        { email: 'grace@example.com', token: TOKEN },
        NOW
      )
    ).rejects.toThrow('Invitation unavailable')
  })
})

test('the invitation lifetime is one week', () => {
  expect(INVITATION_LIFETIME_MS).toBe(7 * 24 * 60 * 60 * 1_000)
})

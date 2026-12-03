import { describe, expect, test } from 'bun:test'
import type { Sql } from 'postgres'

import { createDatabase } from '../../src/connection'
import {
  listWorkspaceMembersForUser,
  readWorkspaceRosterForMember,
} from '../../src/workspace-invitations'

// adea#292: the member roster behind the Share dialog and the sharing hint was one of the two
// routes behind most Worker CPU-limit errors. Each statement a request sends costs Worker CPU
// (query build, protocol encode and decode), so this counts the statements one roster read
// sends. The real Postgres.js client and drizzle session build every query; the client's
// `unsafe()` answers from a stub, so nothing connects. The membership refusal itself is covered
// against a real database in tests/integration/sharing.test.ts.

const URL = 'postgresql://app:secret@db.example.com:5432/agent_hq?sslmode=require'
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const PRINCIPAL = { kind: 'user' as const, userId: '00000000-0000-4000-8000-0000000000a1' }

type Statement = { sql: string; params: unknown[] }

function recording(answer: (statement: Statement) => unknown[][]) {
  const statements: Statement[] = []
  const connection = createDatabase(URL)
  ;(connection.client as { unsafe: unknown }).unsafe = (query: string, params: unknown[] = []) => {
    const statement = { sql: String(query), params }
    statements.push(statement)
    const rows = answer(statement)
    return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) })
  }
  return {
    db: connection.db,
    statements,
    close: () => (connection.client as Sql).end({ timeout: 0 }),
  }
}

const memberRow = (userId: string, name: string, role: string) => [
  '2026-11-01T00:00:00.000Z',
  name,
  role,
  userId,
]

/** The values a statement binds, whether sent plain or wrapped with a stated type. */
function boundValues(params: readonly unknown[]): unknown[] {
  return params.map((value) =>
    value !== null && typeof value === 'object' && 'value' in value
      ? (value as { value: unknown }).value
      : value
  )
}

describe('listWorkspaceMembersForUser', () => {
  test('a member reads the roster in one statement', async () => {
    const { db, statements, close } = recording(() => [
      memberRow(PRINCIPAL.userId, 'Ada', 'owner'),
      memberRow('00000000-0000-4000-8000-0000000000a2', 'Grace', 'member'),
    ])
    try {
      const members = await listWorkspaceMembersForUser(db, WORKSPACE_ID, PRINCIPAL)
      expect(members).toEqual([
        { displayName: 'Ada', role: 'owner', userId: PRINCIPAL.userId },
        { displayName: 'Grace', role: 'member', userId: '00000000-0000-4000-8000-0000000000a2' },
      ])
      // Was 2: an own-membership read, then the roster.
      expect(statements).toHaveLength(1)
    } finally {
      await close()
    }
  })

  test('the one statement still requires the asking principal to be a member', async () => {
    const { db, statements, close } = recording(() => [])
    try {
      const [statement] = await listWorkspaceMembersForUser(db, WORKSPACE_ID, PRINCIPAL).then(
        () => {
          throw new Error('a non-member must be refused')
        },
        (error: Error) => {
          expect(error.message).toBe('Workspace unavailable')
          return statements
        }
      )
      expect(statements).toHaveLength(1)
      // The membership condition is part of the query, bound to this principal and workspace.
      expect(statement!.sql).toMatch(
        /exists \(select .* from "app"\."workspace_memberships" "own_membership" where/
      )
      const bound = boundValues(statement!.params)
      expect(bound).toContain(PRINCIPAL.userId)
      expect(bound.filter((value) => value === WORKSPACE_ID)).toHaveLength(2)
    } finally {
      await close()
    }
  })
})

// The members route reads the roster and the asking principal's membership together (adea#292):
// one statement in place of the membership read and the roster read the route used to send.
const rosterRow = (
  userId: string,
  name: string,
  role: string,
  deletionRequestedAt: string | null
) => ['2026-11-01T00:00:00.000Z', deletionRequestedAt, name, role, userId]

describe('readWorkspaceRosterForMember', () => {
  test('one statement answers the membership and the roster', async () => {
    const { db, statements, close } = recording(() => [
      rosterRow(PRINCIPAL.userId, 'Ada', 'member', null),
      rosterRow('00000000-0000-4000-8000-0000000000a2', 'Grace', 'owner', null),
    ])
    try {
      const read = await readWorkspaceRosterForMember(db, WORKSPACE_ID, PRINCIPAL)
      expect(read).toEqual({
        membership: { role: 'member', userId: PRINCIPAL.userId, workspaceId: WORKSPACE_ID },
        members: [
          { displayName: 'Ada', role: 'member', userId: PRINCIPAL.userId },
          { displayName: 'Grace', role: 'owner', userId: '00000000-0000-4000-8000-0000000000a2' },
        ],
      })
      expect(statements).toHaveLength(1)
      // Archived workspaces are excluded as the membership read excludes them, and the asking
      // principal's membership is still a condition of the query.
      expect(statements[0]!.sql).toMatch(/"app"\."workspaces"\."deleted_at" is null/)
      expect(statements[0]!.sql).toMatch(
        /exists \(select .* from "app"\."workspace_memberships" "own_membership" where/
      )
      // Each id is bound with its uuid type so the statement goes out in one round trip.
      const values = statements[0]!.params.map((param) =>
        param && typeof param === 'object' && 'value' in param ? param.value : param
      )
      expect(values).toContain(PRINCIPAL.userId)
    } finally {
      await close()
    }
  })

  test('a requested deletion marks the membership pending, as the membership read does', async () => {
    const { db, close } = recording(() => [
      rosterRow(PRINCIPAL.userId, 'Ada', 'owner', '2026-11-20T00:00:00.000Z'),
    ])
    try {
      const read = await readWorkspaceRosterForMember(db, WORKSPACE_ID, PRINCIPAL)
      expect(read.membership).toEqual({
        role: 'owner',
        userId: PRINCIPAL.userId,
        workspaceId: WORKSPACE_ID,
        deletionPending: true,
      })
      expect(read.members).toHaveLength(1)
    } finally {
      await close()
    }
  })

  test('no rows is no membership and no roster', async () => {
    const { db, statements, close } = recording(() => [])
    try {
      expect(await readWorkspaceRosterForMember(db, WORKSPACE_ID, PRINCIPAL)).toEqual({
        membership: null,
        members: [],
      })
      expect(statements).toHaveLength(1)
    } finally {
      await close()
    }
  })
})

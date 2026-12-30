import { describe, expect, test } from 'bun:test'
import type { Sql } from 'postgres'

import { createDatabase } from '../../src/connection'
import {
  findUserPrincipalsByAuthIdentity,
  resolveTemporaryUserSession,
  type PrincipalWorkspaceRead,
} from '../../src/identity'

// A cookie event stream reauthorizes every 30s. Its principal lookup already joins the caller's
// membership, so the same statement also checks for waiting events: one statement instead of the
// membership/events read that used to follow it. The real Postgres.js client and drizzle session
// build every query; the client's `unsafe()` answers from a stub, so nothing connects. The
// membership semantics against a real database are covered by tests/integration/identity.test.ts
// and tests/integration/workspaces.test.ts.

const URL = 'postgresql://app:secret@db.example.com:5432/agent_hq'
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CONTROL_PLANE_ID = 'wsp_01JABCDEF0123456789ABCDEFG'
const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const PRINCIPAL = { kind: 'user' as const, userId: USER_ID }
const IDENTITY = { provider: 'better-auth', subject: 'subject-1' }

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

function boundValues(params: readonly unknown[]): unknown[] {
  return params.map((value) =>
    value !== null && typeof value === 'object' && 'value' in value
      ? (value as { value: unknown }).value
      : value
  )
}

/** Columns in the order `findUserPrincipalsByAuthIdentity` selects them. */
const accountRow = (eventsWaiting: boolean | undefined, member: boolean): unknown[] => [
  member ? CONTROL_PLANE_ID : null,
  null,
  member ? WORKSPACE_ID : null,
  member ? 'member' : null,
  member ? USER_ID : null,
  member ? WORKSPACE_ID : null,
  false,
  null,
  USER_ID,
  ...(eventsWaiting === undefined ? [] : [eventsWaiting]),
]

/** Columns in the order `resolveTemporaryUserSession` selects them. */
const temporaryRow = (eventsWaiting: boolean | undefined, member: boolean): unknown[] => [
  member ? CONTROL_PLANE_ID : null,
  null,
  member ? WORKSPACE_ID : null,
  member ? 'member' : null,
  member ? USER_ID : null,
  member ? WORKSPACE_ID : null,
  false,
  USER_ID,
  ...(eventsWaiting === undefined ? [] : [eventsWaiting]),
]

describe('principal workspace access with waiting events', () => {
  test('the account lookup reads membership, scope and waiting events in one statement', async () => {
    const { db, statements, close } = recording(() => [accountRow(true, true)])
    const reads: Array<{ eventsWaiting?: boolean; userId: string; read: PrincipalWorkspaceRead }> =
      []
    try {
      const principal = await findUserPrincipalsByAuthIdentity(db, IDENTITY, {
        access: {
          afterSequence: 12,
          onRead: (userId, read) => reads.push({ eventsWaiting: read.eventsWaiting, read, userId }),
          workspaceId: WORKSPACE_ID,
        },
      })
      expect(principal).toEqual([PRINCIPAL])
      expect(statements).toHaveLength(1)
      expect(statements[0]!.sql).toMatch(/exists \(select 1 from "app"\."workspace_events"/)
      expect(boundValues(statements[0]!.params)).toContain(12)
      expect(boundValues(statements[0]!.params)).toContain(WORKSPACE_ID)
      expect(reads).toEqual([
        {
          eventsWaiting: true,
          userId: USER_ID,
          read: {
            membership: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
            scope: { workspaceId: CONTROL_PLANE_ID },
            eventsWaiting: true,
          },
        },
      ])
    } finally {
      await close()
    }
  })

  test('a member with no waiting events is reported false in the same statement', async () => {
    const { db, statements, close } = recording(() => [accountRow(false, true)])
    const reads: PrincipalWorkspaceRead[] = []
    try {
      await findUserPrincipalsByAuthIdentity(db, IDENTITY, {
        access: {
          afterSequence: 12,
          onRead: (_userId, read) => reads.push(read),
          workspaceId: WORKSPACE_ID,
        },
      })
      expect(statements).toHaveLength(1)
      expect(reads).toHaveLength(1)
      expect(reads[0]?.membership?.role).toBe('member')
      expect(reads[0]?.eventsWaiting).toBe(false)
    } finally {
      await close()
    }
  })

  test('a non-member has no membership, scope or waiting events even when the log has one', async () => {
    const { db, statements, close } = recording(() => [accountRow(true, false)])
    const reads: PrincipalWorkspaceRead[] = []
    try {
      await findUserPrincipalsByAuthIdentity(db, IDENTITY, {
        access: {
          afterSequence: 12,
          onRead: (_userId, read) => reads.push(read),
          workspaceId: WORKSPACE_ID,
        },
      })
      expect(statements).toHaveLength(1)
      expect(statements[0]!.sql).toMatch(/exists \(select 1 from "app"\."workspace_events"/)
      expect(reads).toEqual([{ membership: null, scope: null, eventsWaiting: false }])
    } finally {
      await close()
    }
  })

  test('without an after sequence the principal statement does not read the event log', async () => {
    const { db, statements, close } = recording(() => [accountRow(undefined, true)])
    const reads: PrincipalWorkspaceRead[] = []
    try {
      await findUserPrincipalsByAuthIdentity(db, IDENTITY, {
        access: {
          onRead: (_userId, read) => reads.push(read),
          workspaceId: WORKSPACE_ID,
        },
      })
      expect(statements).toHaveLength(1)
      expect(statements[0]!.sql).not.toContain('workspace_events')
      expect(reads).toEqual([
        {
          membership: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
          scope: { workspaceId: CONTROL_PLANE_ID },
        },
      ])
    } finally {
      await close()
    }
  })

  test('the temporary guest lookup combines membership and waiting events too', async () => {
    const { db, statements, close } = recording(() => [temporaryRow(true, true)])
    const reads: PrincipalWorkspaceRead[] = []
    try {
      const principal = await resolveTemporaryUserSession(db, 'digest', undefined, {
        afterSequence: 4,
        onRead: (_userId, read) => reads.push(read),
        workspaceId: WORKSPACE_ID,
      })
      expect(principal).toEqual(PRINCIPAL)
      expect(statements).toHaveLength(1)
      expect(statements[0]!.sql).toMatch(/exists \(select 1 from "app"\."workspace_events"/)
      expect(boundValues(statements[0]!.params)).toContain(4)
      expect(reads).toEqual([
        {
          membership: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
          scope: { workspaceId: CONTROL_PLANE_ID },
          eventsWaiting: true,
        },
      ])
    } finally {
      await close()
    }
  })

  test('an expired or missing temporary session reads nothing and still sends one statement', async () => {
    const { db, statements, close } = recording(() => [])
    const reads: PrincipalWorkspaceRead[] = []
    try {
      expect(
        await resolveTemporaryUserSession(db, 'digest', undefined, {
          afterSequence: 4,
          onRead: (_userId, read) => reads.push(read),
          workspaceId: WORKSPACE_ID,
        })
      ).toBeNull()
      expect(statements).toHaveLength(1)
      expect(reads).toEqual([])
    } finally {
      await close()
    }
  })
})

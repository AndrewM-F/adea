import { describe, expect, test } from 'bun:test'
import { Duplex } from 'node:stream'
import { eq } from 'drizzle-orm'
import postgres, { type Sql } from 'postgres'

import { createDatabase } from '../../src/connection'
import { findWorkspaceMembershipAndScope } from '../../src/control-plane-identifiers'
import { resolveDesktopSessionRecord } from '../../src/desktop-auth'
import {
  resolveDesktopSessionWithMembershipAndScope,
  resolveDesktopSessionWithRoster,
} from '../../src/desktop-session-reads'
import { workspaces } from '../../src/schema'
import { statementParameters } from '../../src/statement-parameters'
import { readWorkspaceRosterForMember } from '../../src/workspace-invitations'

// adea#292: every desktop request opens a fresh connection and runs the desktop session lookup and
// one workspace read. Postgres.js sends a statement in one round trip only when it knows every
// parameter's type; otherwise it sends Parse/Describe/Flush, waits, then Bind/Execute/Sync. These
// tests run the real Postgres.js client and drizzle session over an in-memory socket that answers
// the startup, and record the protocol messages each statement's first write carries.

const URL = 'postgresql://app:secret@db.example.com:5432/agent_hq'
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const PRINCIPAL = { kind: 'user' as const, userId: '00000000-0000-4000-8000-0000000000a1' }

// AuthenticationOk, then ReadyForQuery (idle).
const READY = Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73])

function messageTypes(data: Buffer): string[] {
  const types: string[] = []
  for (let offset = 0; offset < data.length;) {
    if (data[offset] === 0) {
      types.push('startup')
      offset += data.readInt32BE(offset)
    } else {
      types.push(String.fromCharCode(data[offset]!))
      offset += 1 + data.readInt32BE(offset + 1)
    }
  }
  return types
}

/** A database whose connections go to an in-memory server that records each write. */
function recordingDatabase() {
  const writes: string[][] = []
  const connection = createDatabase(URL)
  ;(connection.client.options as { socket?: unknown }).socket = async () =>
    new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        const types = messageTypes(chunk)
        writes.push(types)
        if (types[0] === 'startup') this.push(READY)
        callback()
      },
    })
  return {
    db: connection.db,
    /** The messages of the first write after the startup: the statement as sent. */
    async statement(): Promise<string[]> {
      for (let i = 0; i < 100 && writes.length < 2; i++) await new Promise((r) => setTimeout(r, 5))
      return writes[1] ?? []
    },
    close: () => (connection.client as Sql).end({ timeout: 0 }),
  }
}

// Parse, Describe, Bind, Execute, Sync: the whole statement in one write.
const ONE_ROUND_TRIP = ['P', 'D', 'B', 'E', 'S']

describe('statements a desktop request runs on every request', () => {
  test('a plain string parameter is sent in one round trip too', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, WORKSPACE_ID))
        .catch(() => {})
      // The connection's statement view states `unknown` for a plain string, so the server infers
      // its type from the query, as it would after a Describe (packages/db/src/connection.ts).
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })

  test('the desktop session lookup is sent in one round trip', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void resolveDesktopSessionRecord(db, {
        credentialDigest: 'digest',
        now: Date.UTC(2026, 10, 29),
        sessionId: '00000000-0000-4000-8000-0000000000c1',
      }).catch(() => {})
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })

  test('the relay membership and scope read is sent in one round trip', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void findWorkspaceMembershipAndScope(db, WORKSPACE_ID, PRINCIPAL).catch(() => {})
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })

  test('the members roster read is sent in one round trip', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void readWorkspaceRosterForMember(db, WORKSPACE_ID, PRINCIPAL).catch(() => {})
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })
})

// adea#292 round 4: a hot desktop route resolves the session and reads its data in one statement,
// so the request runs that one statement after the connection's startup and nothing else.
describe('a hot desktop route sends one statement in one round trip', () => {
  const LOOKUP = {
    credentialDigest: 'digest',
    now: Date.UTC(2026, 10, 29),
    sessionId: '00000000-0000-4000-8000-0000000000c1',
  }

  test('the session with the relay membership and scope', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void resolveDesktopSessionWithMembershipAndScope(db, LOOKUP, WORKSPACE_ID).catch(() => {})
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })

  test('the session with the members roster', async () => {
    const { db, statement, close } = recordingDatabase()
    try {
      void resolveDesktopSessionWithRoster(db, LOOKUP, WORKSPACE_ID).catch(() => {})
      expect(await statement()).toEqual(ONE_ROUND_TRIP)
    } finally {
      await close()
    }
  })
})

describe('statementParameters', () => {
  test('binds each value with the type of the column it is compared with', async () => {
    const client = postgres(URL)
    try {
      const typed = statementParameters({ $client: client })
      const at = new Date(Date.UTC(2026, 10, 29, 12))
      const bound = [
        typed.uuid(WORKSPACE_ID),
        typed.text('digest'),
        typed.boolean(false),
        typed.timestamptz(at),
      ].map((fragment) =>
        fragment.queryChunks.find((chunk) => typeof chunk === 'object' && chunk && 'type' in chunk)
      )
      expect(bound).toEqual([
        expect.objectContaining({ value: WORKSPACE_ID, type: 2950 }),
        expect.objectContaining({ value: 'digest', type: 25 }),
        expect.objectContaining({ value: false, type: 16 }),
        // The string drizzle's timestamp column sends for the same Date.
        expect.objectContaining({ value: at.toISOString(), type: 1184 }),
      ])
    } finally {
      await client.end({ timeout: 0 })
    }
  })

  test('without a Postgres.js client the plain value is bound, as before', () => {
    const typed = statementParameters({})
    expect(typed.uuid(WORKSPACE_ID).queryChunks).toContain(WORKSPACE_ID)
    expect(typed.boolean(true).queryChunks).toContain(true)
  })
})

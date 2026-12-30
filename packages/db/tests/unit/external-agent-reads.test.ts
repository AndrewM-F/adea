import { describe, expect, test } from 'bun:test'
import type { Sql } from 'postgres'

import { createDatabase } from '../../src/connection'
import {
  externalAgentLinkForBearer,
  externalAgentReplyTarget,
} from '../../src/external-agent-lookups'

// The MCP relay resolves a bearer and then a reply claim on every tool call. Both reads used to
// take two statements (direct token then OAuth token; connection then claim). They are now one
// each, and these tests count the statements through the real Postgres.js/Drizzle path.
const URL = 'postgresql://app:secret@db.example.com:5432/agent_hq'
const DIRECT = '1'.repeat(64)
const OAUTH = '2'.repeat(64)
const CLAIM = '3'.repeat(64)
const CONN = '00000000-0000-4000-8000-000000000001'
const DELIVERY = '00000000-0000-4000-8000-000000000002'
const RECIPIENT_KEY = 'r'.repeat(43)
const NOW = new Date('2026-06-01T00:00:00.000Z')
const ANSWER_DUE = '2026-06-01T01:00:00.000Z'
const CLAIM_EXPIRES = '2026-06-02T00:00:00.000Z'

type Statement = { sql: string; params: unknown[] }

function recording(answer: (statement: Statement) => unknown[][]) {
  const statements: Statement[] = []
  const connection = createDatabase(URL)
  ;(connection.client as { unsafe: unknown }).unsafe = (query: string, params: unknown[] = []) => {
    const statement = { sql: String(query).replace(/\s+/g, ' ').trim(), params }
    statements.push(statement)
    const rows = answer(statement)
    const result = Promise.resolve(rows)
    return Object.assign(result, { values: () => result })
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

const bearerRow = [CONN, 'openai_dot', 'ready', RECIPIENT_KEY]
const targetRow = [
  ANSWER_DUE,
  CLAIM_EXPIRES,
  CONN,
  'ready',
  DELIVERY,
  'delivery-key-1',
  'sent',
  'message',
  RECIPIENT_KEY,
]

describe('external agent bearer lookup', () => {
  test('resolves a direct or OAuth bearer in one statement, preferring the direct link', async () => {
    for (const digest of [DIRECT, OAUTH]) {
      const { db, statements, close } = recording(() => [bearerRow])
      try {
        const link = await externalAgentLinkForBearer(db, digest, NOW)
        expect(link).toEqual({
          id: CONN,
          provider: 'openai_dot',
          recipientKey: RECIPIENT_KEY,
          state: 'ready',
        })
        expect(statements).toHaveLength(1)
        const [statement] = statements
        expect(statement!.sql).toContain('union all')
        expect(statement!.sql).toContain('0 as "bearer_rank"')
        expect(statement!.sql).toContain('1 as "bearer_rank"')
        expect(statement!.sql).toContain('order by "bearer_rank" asc limit')
        expect(boundValues(statement!.params)).toContain(digest)
        expect(boundValues(statement!.params)).toContain('access')
      } finally {
        await close()
      }
    }
  })

  test('returns undefined when neither token exists, still in one statement', async () => {
    const { db, statements, close } = recording(() => [])
    try {
      expect(await externalAgentLinkForBearer(db, DIRECT, NOW)).toBeUndefined()
      expect(statements).toHaveLength(1)
    } finally {
      await close()
    }
  })
})

describe('external agent reply target', () => {
  test('checks the link and its claim together in one statement', async () => {
    const { db, statements, close } = recording(() => [targetRow])
    try {
      const target = await externalAgentReplyTarget(db, {
        claimDigest: CLAIM,
        connectionId: CONN,
        now: NOW,
      })
      expect(target).toEqual({
        connectionId: CONN,
        deliveryId: DELIVERY,
        deliveryKey: 'delivery-key-1',
        late: false,
        purpose: 'message',
        recipientKey: RECIPIENT_KEY,
      })
      expect(statements).toHaveLength(1)
      const [statement] = statements
      expect(statement!.sql).toContain('left join "app"."external_agent_deliveries"')
      expect(boundValues(statement!.params)).toEqual([CLAIM, CONN, 1])
    } finally {
      await close()
    }
  })

  test('keeps the refusal order and late marking on the joined row', async () => {
    const cases: readonly [unknown[] | null, string | Record<string, unknown>][] = [
      [null, { refused: 'connection_unknown' }],
      [
        [
          ANSWER_DUE,
          CLAIM_EXPIRES,
          CONN,
          'revoked',
          DELIVERY,
          'delivery-key-1',
          'sent',
          'message',
          RECIPIENT_KEY,
        ],
        { refused: 'connection_revoked' },
      ],
      [
        [null, null, CONN, 'revoked', null, null, null, null, RECIPIENT_KEY],
        { refused: 'connection_revoked' },
      ],
      [
        [null, null, CONN, 'ready', null, null, null, null, RECIPIENT_KEY],
        { refused: 'claim_unknown' },
      ],
      [
        [
          ANSWER_DUE,
          CLAIM_EXPIRES,
          CONN,
          'ready',
          DELIVERY,
          'delivery-key-1',
          'cancelled',
          'message',
          RECIPIENT_KEY,
        ],
        { refused: 'delivery_cancelled' },
      ],
      [
        [
          '2026-05-31T00:00:00.000Z',
          '2026-06-01T00:00:00.000Z',
          CONN,
          'ready',
          DELIVERY,
          'delivery-key-1',
          'sent',
          'message',
          RECIPIENT_KEY,
        ],
        { refused: 'claim_expired' },
      ],
      [
        [
          '2026-05-31T00:00:00.000Z',
          CLAIM_EXPIRES,
          CONN,
          'ready',
          DELIVERY,
          'delivery-key-1',
          'sent',
          'message',
          RECIPIENT_KEY,
        ],
        {
          connectionId: CONN,
          deliveryId: DELIVERY,
          deliveryKey: 'delivery-key-1',
          late: true,
          purpose: 'message',
          recipientKey: RECIPIENT_KEY,
        },
      ],
    ]
    for (const [row, expected] of cases) {
      const { db, statements, close } = recording(() => (row ? [row] : []))
      try {
        expect(
          await externalAgentReplyTarget(db, {
            claimDigest: CLAIM,
            connectionId: CONN,
            now: NOW,
          })
        ).toEqual(expected as never)
        expect(statements).toHaveLength(1)
      } finally {
        await close()
      }
    }
  })

  test('accepts a token digest instead of an already-read connection id in the same one statement', async () => {
    const { db, statements, close } = recording(() => [targetRow])
    try {
      const target = await externalAgentReplyTarget(db, {
        claimDigest: CLAIM,
        now: NOW,
        tokenDigest: DIRECT,
      })
      expect(target).toMatchObject({ connectionId: CONN, deliveryId: DELIVERY })
      expect(statements).toHaveLength(1)
      const values = boundValues(statements[0]!.params)
      expect(values).toEqual([CLAIM, DIRECT, 1])
      expect(statements[0]!.sql).toContain('"external_agent_connections"."token_digest" = $2')
    } finally {
      await close()
    }
  })
})

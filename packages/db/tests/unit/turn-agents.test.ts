import { expect, test } from 'bun:test'
import { PgDialect } from 'drizzle-orm/pg-core'

import { hostMessageId, leadTurnIntentColumns, takesDirectTurns } from '../../src/turn-agents'

test('direct turns are for an active lead, or one that runs on a machine, outside any project', () => {
  const { sql, params } = new PgDialect().sqlToQuery(takesDirectTurns())
  expect(sql).toContain('"is_workspace_lead" = $1 or (')
  expect(sql).toContain('not exists (')
  expect(sql).toContain('external_agent_bindings')
  expect(sql).toContain('"lifecycle_state" = $3')
  expect(sql).toEndWith('"project_id" is null)')
  expect(params[0]).toBeTrue()
  expect(params[2]).toBe('active')
})

test('a turn runs under the message its prompt was last sealed for', () => {
  expect(hostMessageId({ messageId: 'sent', promptMessageId: null })).toBe('sent')
  expect(hostMessageId({ messageId: 'sent', promptMessageId: 'sealed-again' })).toBe('sealed-again')
})

test('a status read never carries the sealed prompt', () => {
  expect(Object.keys(leadTurnIntentColumns)).toContain('messageId')
  expect(Object.keys(leadTurnIntentColumns)).not.toContain('promptSealed')
})

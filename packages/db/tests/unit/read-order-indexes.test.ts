import { expect, test } from 'bun:test'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import { encodeArtifactCursor, listArtifactsForUserPage } from '../../src/artifacts'
import type { AgentHqDatabase } from '../../src/connection'
import { artifacts } from '../../src/schema'

/** An index's columns after its equality prefix, as the `order by` that reads it forwards. */
const indexOrder = (table: PgTable, name: string) => {
  const found = getTableConfig(table).indexes.find((index) => index.config.name === name)
  return found!.config.columns.slice(1).map((column) => {
    const { name: columnName, indexConfig } = column as unknown as {
      name: string
      indexConfig: { nulls: string; order: string }
    }
    return `${columnName} ${indexConfig.order} nulls ${indexConfig.nulls}`
  })
}

// PostgreSQL reads an index for an order only when the null placement matches too, even for
// columns that are never null. `desc` alone means nulls first, and the page index is declared
// nulls last: the page sorted every artifact of the workspace.
test('the artifact page asks for exactly the order of its index', async () => {
  const statements: string[] = []
  const database = drizzle(async (text) => {
    statements.push(text)
    // The reader's projects and role first, then the group conversations they were admitted to.
    return { rows: statements.length === 1 ? [[null, null, 'owner']] : [] }
  })
  const before = encodeArtifactCursor({
    createdAt: '2026-12-22T16:00:00.000001Z',
    id: '0a2b3c4d-0000-4000-8000-000000000001',
  })
  await listArtifactsForUserPage(
    database as unknown as AgentHqDatabase,
    'workspace',
    { userId: 'user' } as never,
    { before }
  ).catch(() => undefined)
  const page = statements.at(-1)!
  const order = /order by (.+) limit/.exec(page)![1]!.replaceAll('"app"."artifacts".', '')
  expect(order.replaceAll('"', '').split(', ')).toEqual(
    indexOrder(artifacts, 'artifacts_workspace_created_idx')
  )
  // One row comparison is a range the index can start at; an `or` of two is only a filter.
  expect(page).toMatch(/\("app"\."artifacts"\."created_at", "app"\."artifacts"\."id"\) < \(/)
})

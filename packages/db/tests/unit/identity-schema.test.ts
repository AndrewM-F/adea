import { describe, expect, test } from 'bun:test'

import { getTableConfig } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pg-proxy'

import {
  authIdentities,
  desktopAuthorizationCodes,
  desktopSessions,
  temporaryUserSessions,
  userProfiles,
  users,
} from '../../src/schema'

const deletes = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).foreignKeys.map((key) => {
    const { columns, foreignTable, foreignColumns } = key.reference()
    return [
      columns.map(({ name }) => name).join(),
      getTableConfig(foreignTable).name,
      foreignColumns.map(({ name }) => name).join(),
      key.onDelete,
    ]
  })

describe('identity schema', () => {
  test('keeps stable users separate from provider identities', () => {
    const userConfig = getTableConfig(users)
    const identityConfig = getTableConfig(authIdentities)

    expect(userConfig.schema).toBe('app')
    expect(identityConfig.schema).toBe('app')
    expect(identityConfig.foreignKeys).toHaveLength(1)
    expect(identityConfig.uniqueConstraints).toHaveLength(1)
    expect(identityConfig.indexes.length).toBeGreaterThan(0)
    expect(Object.keys(users)).not.toContain('subject')
    expect(Object.keys(users)).not.toContain('provider')
  })

  test('stores only digests for short-lived desktop credentials', () => {
    const codeConfig = getTableConfig(desktopAuthorizationCodes)
    const sessionConfig = getTableConfig(desktopSessions)

    expect(codeConfig.schema).toBe('app')
    expect(sessionConfig.schema).toBe('app')
    expect(codeConfig.foreignKeys).toHaveLength(1)
    expect(sessionConfig.foreignKeys).toHaveLength(1)
    expect(codeConfig.columns.map(({ name }) => name)).not.toContain('code')
    expect(sessionConfig.columns.map(({ name }) => name)).not.toContain('credential')
    expect(sessionConfig.uniqueConstraints).toHaveLength(1)
  })

  test('ending an account removes its sign-ins and profile but never a claimed temporary account', () => {
    expect(deletes(authIdentities)).toEqual([['user_id', 'users', 'id', 'cascade']])
    expect(deletes(userProfiles)).toEqual([['user_id', 'users', 'id', 'cascade']])
    expect(deletes(temporaryUserSessions)).toEqual([
      ['user_id', 'users', 'id', 'restrict'],
      ['claimed_by_user_id', 'users', 'id', 'restrict'],
    ])
  })

  test('a change to an account moves its updated time without the caller setting it', () => {
    const before = Date.now()
    const { sql, params } = drizzle(async () => ({ rows: [] }))
      .update(users)
      .set({ displayName: 'New name' })
      .toSQL()
    expect(sql).toContain('"updated_at" = ')
    const stamped = params.map((value) => Date.parse(String(value))).find((time) => time >= before)
    expect(stamped).toBeLessThanOrEqual(Date.now())
  })
})

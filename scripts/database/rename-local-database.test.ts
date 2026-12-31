import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'

import {
  ADEA_NAMES,
  LEGACY_NAMES,
  renamePlan,
  renameStatements,
  rewriteLocalUrls,
} from './rename-local-database.ts'
import { runHostEffect } from '../tooling/host-effect.ts'

const legacyRoles = [LEGACY_NAMES.admin, LEGACY_NAMES.app, LEGACY_NAMES.migration]
const adeaRoles = [ADEA_NAMES.admin, ADEA_NAMES.app, ADEA_NAMES.migration]

describe('renaming a pre-Adea local database', () => {
  test('a server set up before the rename gets its database and every role renamed', () => {
    const plan = renamePlan({
      databases: ['postgres', 'agent_hq'],
      roles: legacyRoles,
      otherSessions: 0,
    })
    expect(plan).toEqual({ status: 'rename', database: true, roles: ['app', 'migration', 'admin'] })
    expect(renameStatements(plan as never)).toEqual([
      'ALTER DATABASE agent_hq RENAME TO adea',
      'ALTER ROLE agent_hq_local_app RENAME TO adea_local_app',
      "ALTER ROLE adea_local_app PASSWORD 'adea_local_app'",
      'ALTER ROLE agent_hq_local_migration RENAME TO adea_local_migration',
      "ALTER ROLE adea_local_migration PASSWORD 'adea_local_migration'",
      'ALTER ROLE agent_hq_local_admin RENAME TO adea_local_admin',
      "ALTER ROLE adea_local_admin PASSWORD 'adea_local_admin'",
    ])
  })

  test('a server that already uses the Adea names is left alone', () => {
    expect(renamePlan({ databases: ['adea'], roles: adeaRoles, otherSessions: 3 })).toEqual({
      status: 'done',
    })
  })

  test('an interrupted rename finishes what is left', () => {
    const plan = renamePlan({
      databases: ['adea'],
      roles: [ADEA_NAMES.app, LEGACY_NAMES.migration, LEGACY_NAMES.admin],
      otherSessions: 0,
    })
    expect(plan).toEqual({ status: 'rename', database: false, roles: ['migration', 'admin'] })
  })

  test('both names for the same thing are refused rather than guessed at', () => {
    expect(
      renamePlan({ databases: ['agent_hq', 'adea'], roles: legacyRoles, otherSessions: 0 })
    ).toMatchObject({
      status: 'refused',
      reason: expect.stringContaining('both agent_hq and adea'),
    })
    expect(
      renamePlan({
        databases: ['agent_hq'],
        roles: [...legacyRoles, ADEA_NAMES.app],
        otherSessions: 0,
      })
    ).toMatchObject({ status: 'refused', reason: expect.stringContaining('adea_local_app') })
  })

  test('a database with other sessions open is refused, never forced', () => {
    expect(
      renamePlan({ databases: ['agent_hq'], roles: legacyRoles, otherSessions: 2 })
    ).toMatchObject({ status: 'refused', reason: expect.stringContaining('2 other session(s)') })
  })

  test('the local env files are rewritten to the new names and nothing else', () => {
    const before = [
      'DATABASE_URL=postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55432/agent_hq?sslmode=disable',
      'DATABASE_MIGRATION_URL=postgresql://agent_hq_local_migration:agent_hq_local_migration@localhost:55432/agent_hq',
      'REMOTE=postgresql://agent_hq_local_app:agent_hq_local_app@db.example.com:5432/agent_hq',
      'OTHER=postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55432/agent_hq_lane',
    ].join('\n')
    expect(rewriteLocalUrls(before).split('\n')).toEqual([
      'DATABASE_URL=postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable',
      'DATABASE_MIGRATION_URL=postgresql://adea_local_migration:adea_local_migration@localhost:55432/adea',
      'REMOTE=postgresql://agent_hq_local_app:agent_hq_local_app@db.example.com:5432/agent_hq',
      'OTHER=postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55432/agent_hq_lane',
    ])
  })
})

describe('rename execution through the local database boundary', () => {
  test('renames the old database and roles, removes its temporary role, and rewrites local URLs', async () => {
    const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { renameLocalDatabase } = await import('./rename-local-database.ts')
    const root = mkdtempSync(join(tmpdir(), 'adea-rename-test-'))
    const web = join(root, 'apps/web')
    mkdirSync(web, { recursive: true })
    const env = join(web, '.env.local')
    writeFileSync(
      env,
      'DATABASE_URL=postgresql://agent_hq_local_app:agent_hq_local_app@localhost:55432/agent_hq\n'
    )
    const statements: string[] = []
    const sql = Object.assign(
      async (strings: TemplateStringsArray) => {
        const query = strings.join('?')
        if (query.includes('pg_database')) return [{ datname: LEGACY_NAMES.database }]
        if (query.includes('pg_roles')) return legacyRoles.map((rolname) => ({ rolname }))
        if (query.includes('pg_stat_activity')) return [{ count: 0 }]
        return [{ role: ADEA_NAMES.app, database: ADEA_NAMES.database }]
      },
      {
        unsafe: async (statement: string) => {
          statements.push(statement)
        },
        close: async () => {},
      }
    )
    // SQL uses a callable tagged-template client, including for an IN-list interpolation.
    // A tagged-template stand-in for Bun's `SQL` class, which a fake cannot be structurally.
    const client = Object.assign(
      (value: TemplateStringsArray | string[]) =>
        Array.isArray(value) && !('raw' in value) ? value : sql(value as TemplateStringsArray),
      { unsafe: sql.unsafe, close: sql.close }
    ) as unknown as SQL
    try {
      await renameLocalDatabase({
        port: '55432',
        root,
        connect: async () => client,
        createApp: () => client,
      })
      expect(statements.some((value) => value.startsWith('CREATE ROLE adea_rename_'))).toBe(true)
      expect(statements).toContain('ALTER DATABASE agent_hq RENAME TO adea')
      expect(statements).toContain('ALTER ROLE agent_hq_local_admin RENAME TO adea_local_admin')
      expect(statements.some((value) => value.startsWith('DROP ROLE IF EXISTS adea_rename_'))).toBe(
        true
      )
      expect(readFileSync(env, 'utf8')).toContain(
        'adea_local_app:adea_local_app@localhost:55432/adea'
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('refuses an occupied legacy database before executing changes and closes the connection', async () => {
  const { renameLocalDatabase } = await import('./rename-local-database.ts')
  let closed = false
  let writes = 0
  // A tagged-template stand-in for Bun's `SQL` class, which a fake cannot be structurally.
  const client = Object.assign(
    (value: TemplateStringsArray | string[]) => {
      if (!('raw' in value)) return value
      const query = value.join('?')
      if (query.includes('pg_database'))
        return Promise.resolve([{ datname: LEGACY_NAMES.database }])
      if (query.includes('pg_roles'))
        return Promise.resolve(legacyRoles.map((rolname) => ({ rolname })))
      return Promise.resolve([{ count: 2 }])
    },
    {
      unsafe: async () => {
        writes += 1
      },
      close: async () => {
        closed = true
      },
    }
  ) as unknown as SQL
  await expect(
    renameLocalDatabase({ port: '55432', root: '/unused', connect: async () => client })
  ).rejects.toThrow('2 other session(s)')
  expect(writes).toBe(0)
  expect(closed).toBe(true)
})

test('fails closed when neither local administrator can authenticate', async () => {
  const { renameLocalDatabase } = await import('./rename-local-database.ts')
  const attempted: string[] = []
  await expect(
    renameLocalDatabase({
      port: '55432',
      root: '/unused',
      connect: async (user: string) => {
        attempted.push(user)
        return null
      },
    })
  ).rejects.toThrow('could not sign in')
  expect(attempted).toEqual([ADEA_NAMES.admin, LEGACY_NAMES.admin])
})

test('a server that already uses the Adea names is only checked, and its env files still catch up', async () => {
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { renameLocalDatabase } = await import('./rename-local-database.ts')
  const root = mkdtempSync(join(tmpdir(), 'adea-rename-done-'))
  mkdirSync(join(root, 'apps/web'), { recursive: true })
  const stale = join(root, 'apps/web/.env')
  const current = join(root, 'apps/web/.dev.vars')
  writeFileSync(
    stale,
    'DATABASE_URL=postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55432/agent_hq\n'
  )
  writeFileSync(current, 'OTHER=1\n')
  let writes = 0
  let closes = 0
  // A tagged-template stand-in for Bun's `SQL` class, which a fake cannot be structurally.
  const client = Object.assign(
    (value: TemplateStringsArray | string[]) => {
      if (!('raw' in value)) return value
      const query = value.join('?')
      if (query.includes('pg_database')) return Promise.resolve([{ datname: ADEA_NAMES.database }])
      if (query.includes('pg_roles'))
        return Promise.resolve(adeaRoles.map((rolname) => ({ rolname })))
      if (query.includes('pg_stat_activity')) return Promise.resolve([{ count: 0 }])
      return Promise.resolve([{ role: ADEA_NAMES.app, database: ADEA_NAMES.database }])
    },
    {
      unsafe: async () => {
        writes += 1
      },
      close: async () => {
        closes += 1
      },
    }
  ) as unknown as SQL
  try {
    await renameLocalDatabase({
      port: '55432',
      root,
      connect: async () => client,
      createApp: () => client,
    })
    expect(writes).toBe(0)
    expect(closes).toBe(2)
    expect(readFileSync(stale, 'utf8')).toBe(
      'DATABASE_URL=postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea\n'
    )
    expect(readFileSync(current, 'utf8')).toBe('OTHER=1\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the command refuses a port that is not a number before it connects anywhere', async () => {
  const { mainEffect } = await import('./rename-local-database.ts')
  for (const port of ['db.example.com', '5432/other', '1'])
    await expect(runHostEffect(mainEffect({ ADEA_POSTGRES_PORT: port }))).rejects.toThrow(
      'ADEA_POSTGRES_PORT must be a port number'
    )
})

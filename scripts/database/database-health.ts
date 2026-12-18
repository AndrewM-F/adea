#!/usr/bin/env node

import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { inspectDatabaseConfiguration } from './database-config.ts'
import { assertLocalTestTargets } from '../orchestration/test-target-guard.ts'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

class QueryFailure extends Error {}

/** The privilege boundary a database role was found to hold. */
export interface DatabasePrivileges {
  canCreateDatabaseObjects: boolean
  canCreateSchemaObjects: boolean
  elevated: boolean
  role: string
}

/** How the health check reaches `psql`, and the environment it inherits from. */
export interface PrivilegeQueryOptions {
  spawn?: typeof spawnSync
  inherited?: Record<string, string | undefined>
}

const PRIVILEGE_QUERY = [
  'SELECT current_user,',
  "has_schema_privilege(current_user, 'app', 'CREATE'),",
  "has_database_privilege(current_user, current_database(), 'CREATE'),",
  'rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls',
  'FROM pg_roles WHERE rolname = current_user;',
].join(' ')

/**
 * The environment `psql` runs with. psql is libpq, which lets inherited `PG*`
 * variables route a connection: `PGHOSTADDR` overrides the destination whatever
 * `PGHOST` says, and `PGSERVICE`, `PGSERVICEFILE` and `PGSYSCONFDIR` pull
 * connection parameters from a service file. So no inherited `PG*` variable
 * survives; the child gets only what the URL names, which is what the target
 * guard checked.
 */
export function libpqEnvironment(
  rawUrl: string,
  inherited: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const url = new URL(rawUrl)
  const kept = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^PG/i.test(name)))
  return {
    ...kept,
    PGCHANNELBINDING: url.searchParams.get('channel_binding') ?? 'prefer',
    PGCONNECT_TIMEOUT: '10',
    PGDATABASE: url.pathname.slice(1),
    PGHOST: url.hostname,
    PGPASSWORD: decodeURIComponent(url.password),
    PGPORT: url.port || '5432',
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
    PGUSER: decodeURIComponent(url.username),
  }
}

export const queryPrivilegesEffect = (
  rawUrl: string,
  { spawn = spawnSync, inherited = process.env }: PrivilegeQueryOptions = {}
) =>
  Effect.gen(function* () {
    const result = yield* hostSync(() =>
      spawn(
        'psql',
        [
          '--no-psqlrc',
          '--tuples-only',
          '--no-align',
          '--field-separator=|',
          '--command',
          PRIVILEGE_QUERY,
        ],
        {
          encoding: 'utf8',
          env: libpqEnvironment(rawUrl, inherited),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
    )

    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return yield* Effect.fail(new Error('psql is required for the database health check'))
    }
    if (result.status !== 0) {
      return yield* Effect.fail(
        new QueryFailure('Database health query failed; connection details were redacted')
      )
    }

    const values = result.stdout.trim().split('|')
    if (values.length !== 8) {
      return yield* Effect.fail(new Error('Database health query returned an unexpected result'))
    }
    const privileges: DatabasePrivileges = {
      canCreateDatabaseObjects: values[2] === 't',
      canCreateSchemaObjects: values[1] === 't',
      elevated: values.slice(3).some((value) => value === 't'),
      role: values[0],
    }
    return privileges
  })

export function queryPrivileges(
  rawUrl: string,
  options: PrivilegeQueryOptions = {}
): DatabasePrivileges {
  return runHostSync(queryPrivilegesEffect(rawUrl, options))
}

/**
 * The local database and roles were renamed from agent_hq* to adea*. A machine set up before that
 * still has the old names in its Compose volume, so a failing local check names the one-time fix.
 */
export function legacyNameHint(
  env: Record<string, string | undefined> = process.env
): string | null {
  try {
    const url = new URL(env.DATABASE_URL ?? '')
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
    if (!loopback || url.pathname !== '/adea') return null
  } catch {
    return null
  }
  return 'If this machine was set up before the rename, its PostgreSQL still has the agent_hq database and roles: run `bun run db:rename-local` once.'
}

/** The health check as the command runs it: a failed check is reported with exit code 1. */
export const mainEffect = () =>
  Effect.gen(function* () {
    // A probe reaches only a local target (see test-target-guard.ts). Its refusal ends the command.
    yield* hostSync(() => assertLocalTestTargets())
    yield* checkPrivilegesEffect().pipe(
      Effect.catch((failure) =>
        Effect.sync(() => {
          const error = failure instanceof HostOperationFailure ? failure.original : failure
          console.error(error instanceof Error ? error.message : 'Database health check failed')
          // Only a failed connection can be the old names; a privilege refusal reached the server.
          const hint = error instanceof QueryFailure ? legacyNameHint(process.env) : null
          if (hint) console.error(hint)
          process.exitCode = 1
        })
      )
    )
  })

/** The privilege boundary check, failing with the first boundary the roles break. */
const checkPrivilegesEffect = () =>
  Effect.gen(function* () {
    const configuration = yield* hostSync(() => inspectDatabaseConfiguration(process.env))
    // The target guard and the configuration check both refuse an unset URL before this point.
    const runtime = yield* queryPrivilegesEffect(process.env.DATABASE_URL as string)
    const migration = yield* queryPrivilegesEffect(process.env.DATABASE_MIGRATION_URL as string)

    if (runtime.elevated || runtime.canCreateSchemaObjects || runtime.canCreateDatabaseObjects) {
      return yield* Effect.fail(new Error('Runtime database role has elevated or DDL privileges'))
    }
    if (
      migration.elevated ||
      !migration.canCreateSchemaObjects ||
      !migration.canCreateDatabaseObjects
    ) {
      return yield* Effect.fail(
        new Error('Migration database role does not match the required privilege boundary')
      )
    }
    if (
      runtime.role !== configuration.runtimeRole ||
      migration.role !== configuration.migrationRole
    ) {
      return yield* Effect.fail(
        new Error('Connected database roles do not match the configured roles')
      )
    }

    console.log(
      `Database health check passed (database=${configuration.database}, runtimeRole=${runtime.role}, migrationRole=${migration.role})`
    )
  })

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  runHostSync(mainEffect())
}

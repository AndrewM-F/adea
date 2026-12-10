#!/usr/bin/env bun
// Renames a local PostgreSQL from the pre-Adea names to the Adea names, once, in place.
//
// The local database and its roles were called agent_hq, agent_hq_local_admin,
// agent_hq_local_app and agent_hq_local_migration. infra/postgres/init now creates adea,
// adea_local_admin, adea_local_app and adea_local_migration, but the init files only run on an
// empty data directory: an existing Compose volume keeps the old names and every URL in the
// repository no longer reaches it. This script renames that database and those roles where they
// stand, so no data is copied or lost:
//
//   bun run db:rename-local                 # the Compose instance on 127.0.0.1:55432
//   ADEA_POSTGRES_PORT=55433 bun run db:rename-local
//
// It only talks to 127.0.0.1. It is idempotent: a server that already uses the Adea names is
// left alone, and a server that has both an old and a new name for the same thing is refused
// rather than guessed at. Renaming the database needs every other session on it closed (stop
// `bun run dev`, test runs and database GUIs first); the script refuses instead of terminating
// them. A role keeps its OID through a rename, so grants, default privileges, object ownership
// and the per-database search_path all follow it; the passwords are reset to the new names,
// which is the local convention (the password of a local role is its name).
//
// Renaming the administrative role needs a session that is not that role, so the script makes a
// temporary superuser for the duration and drops it afterwards. Finally it rewrites the old local
// URLs in the ignored apps/web env files (.env, .env.local, .dev.vars) so they match the server.

import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const LEGACY_NAMES = Object.freeze({
  database: 'agent_hq',
  admin: 'agent_hq_local_admin',
  app: 'agent_hq_local_app',
  migration: 'agent_hq_local_migration',
})

export const ADEA_NAMES = Object.freeze({
  database: 'adea',
  admin: 'adea_local_admin',
  app: 'adea_local_app',
  migration: 'adea_local_migration',
})

/** The role kinds the rename covers, in the order the statements run. */
export type RoleKind = 'app' | 'migration' | 'admin'

const ROLE_KINDS = ['app', 'migration', 'admin'] as const

/** What the server holds: the names that exist, and the sessions on the legacy database. */
export interface ServerState {
  readonly databases: readonly string[]
  readonly roles: readonly string[]
  readonly otherSessions: number
}

/** What the rename decides: nothing to do, a refusal, or the work that is left. */
export type RenamePlan =
  | { status: 'done' }
  | { status: 'refused'; reason: string }
  | { status: 'rename'; database: boolean; roles: RoleKind[] }

/**
 * Decides what to rename from what the server holds. Pure, so the decisions are testable without
 * a server: `databases` and `roles` are the names that exist, `otherSessions` counts the sessions
 * connected to the legacy database other than this script's own.
 */
export function renamePlan({ databases, roles, otherSessions }: ServerState): RenamePlan {
  const hasDatabase = (name: string) => databases.includes(name)
  const hasRole = (name: string) => roles.includes(name)

  if (hasDatabase(LEGACY_NAMES.database) && hasDatabase(ADEA_NAMES.database))
    return {
      status: 'refused',
      reason: `both ${LEGACY_NAMES.database} and ${ADEA_NAMES.database} exist; nothing was renamed. Keep the one you want and drop or rename the other yourself.`,
    }
  const clashing = ROLE_KINDS.filter(
    (kind) => hasRole(LEGACY_NAMES[kind]) && hasRole(ADEA_NAMES[kind])
  )
  if (clashing.length > 0)
    return {
      status: 'refused',
      reason: `both ${clashing.map((kind) => `${LEGACY_NAMES[kind]} and ${ADEA_NAMES[kind]}`).join(', ')} exist; nothing was renamed.`,
    }

  const database = hasDatabase(LEGACY_NAMES.database)
  const renamedRoles = ROLE_KINDS.filter((kind) => hasRole(LEGACY_NAMES[kind]))
  if (!database && renamedRoles.length === 0) return { status: 'done' }
  if (database && otherSessions > 0)
    return {
      status: 'refused',
      reason: `${otherSessions} other session(s) are connected to ${LEGACY_NAMES.database}. Stop the dev server, test runs and database tools using it, then run this again.`,
    }
  return { status: 'rename', database, roles: renamedRoles }
}

/** The work one plan leaves: whether the database is renamed, and which roles. */
export interface RenameWork {
  readonly database: boolean
  readonly roles: readonly RoleKind[]
}

/**
 * The statements one plan runs, in order. Every name is a fixed constant above, never input.
 */
export function renameStatements(plan: RenameWork): string[] {
  const statements: string[] = []
  if (plan.database)
    statements.push(`ALTER DATABASE ${LEGACY_NAMES.database} RENAME TO ${ADEA_NAMES.database}`)
  for (const kind of plan.roles) {
    statements.push(`ALTER ROLE ${LEGACY_NAMES[kind]} RENAME TO ${ADEA_NAMES[kind]}`)
    statements.push(`ALTER ROLE ${ADEA_NAMES[kind]} PASSWORD '${ADEA_NAMES[kind]}'`)
  }
  return statements
}

const LOCAL_URL =
  /(postgres(?:ql)?:\/\/)agent_hq_local_(app|migration|admin):agent_hq_local_\2@((?:127\.0\.0\.1|localhost)(?::\d+)?)\/agent_hq(?![A-Za-z0-9_])/g

/** Rewrites the pre-Adea local connection strings in one env file's text. */
export function rewriteLocalUrls(text: string): string {
  return text.replace(LOCAL_URL, '$1adea_local_$2:adea_local_$2@$3/adea')
}

function url(user: string, password: string, port: string, database = 'postgres'): string {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}?sslmode=disable`
}

async function tryConnect(user: string, password: string, port: string): Promise<SQL | null> {
  const sql = new SQL(url(user, password, port), { max: 1, connectionTimeout: 5 })
  try {
    await sql`select 1`
    return sql
  } catch {
    await sql.close().catch(() => {})
    return null
  }
}

async function readState(
  sql: SQL
): Promise<{ databases: string[]; roles: string[]; otherSessions: number }> {
  const names = [...Object.values(LEGACY_NAMES), ...Object.values(ADEA_NAMES)]
  const databases = (
    await sql<{ datname: string }[]>`
      select datname from pg_database where datname in ${sql(names)}`
  ).map((row) => row.datname)
  const roles = (
    await sql<{ rolname: string }[]>`select rolname from pg_roles where rolname in ${sql(names)}`
  ).map((row) => row.rolname)
  const [{ count }] = await sql<{ count: number }[]>`
    select count(*)::int as count from pg_stat_activity
    where datname = ${LEGACY_NAMES.database} and pid <> pg_backend_pid()`
  return { databases, roles, otherSessions: count }
}

async function run(sql: SQL, statements: readonly string[]): Promise<void> {
  for (const statement of statements) {
    await sql.unsafe(statement)
    console.log(`  ${statement.replace(/PASSWORD '.*'$/, "PASSWORD '…'")}`)
  }
}

/** The client options this script sets. */
export interface ClientOptions {
  readonly max?: number
  readonly connectionTimeout?: number
}

/** What the rename is asked for, and the two seams a test replaces. */
export interface RenameLocalDatabaseOptions {
  readonly port: string
  readonly root: string
  readonly connect?: (user: string, password: string, port: string) => Promise<SQL | null>
  readonly createApp?: (connectionUrl: string, options: ClientOptions) => SQL
}

export async function renameLocalDatabase({
  port,
  root,
  connect = tryConnect,
  createApp = (connectionUrl: string, options: ClientOptions) => new SQL(connectionUrl, options),
}: RenameLocalDatabaseOptions): Promise<void> {
  const admin =
    (await connect(ADEA_NAMES.admin, ADEA_NAMES.admin, port)) ??
    (await connect(LEGACY_NAMES.admin, LEGACY_NAMES.admin, port))
  if (!admin)
    throw new Error(
      `could not sign in to 127.0.0.1:${port} as ${ADEA_NAMES.admin} or ${LEGACY_NAMES.admin}; is the local PostgreSQL running (docker compose up -d --wait postgres)?`
    )

  let plan: RenamePlan
  try {
    plan = renamePlan(await readState(admin))
  } catch (error) {
    await admin.close()
    throw error
  }
  if (plan.status === 'refused') {
    await admin.close()
    throw new Error(plan.reason)
  }
  if (plan.status === 'done') {
    await admin.close()
    console.log(`127.0.0.1:${port} already uses the Adea database and role names.`)
  } else if (!plan.roles.includes('admin')) {
    try {
      await run(admin, renameStatements(plan))
    } finally {
      await admin.close()
    }
  } else {
    // The session user cannot be renamed, so a temporary superuser renames the admin role.
    const temporary = `adea_rename_${randomBytes(6).toString('hex')}`
    const password = randomBytes(24).toString('hex')
    await admin.unsafe(`CREATE ROLE ${temporary} LOGIN SUPERUSER PASSWORD '${password}'`)
    await admin.close()
    let renamer: SQL | null = null
    try {
      renamer = await connect(temporary, password, port)
      if (!renamer) throw new Error('could not sign in as the temporary renaming role')
      await run(renamer, renameStatements(plan))
    } finally {
      await renamer?.close()
      const cleanup =
        (await connect(ADEA_NAMES.admin, ADEA_NAMES.admin, port)) ??
        (await connect(LEGACY_NAMES.admin, LEGACY_NAMES.admin, port))
      if (cleanup) {
        await cleanup.unsafe(`DROP ROLE IF EXISTS ${temporary}`)
        await cleanup.close()
      } else {
        console.error(`could not drop the temporary role ${temporary}; drop it by hand`)
      }
    }
  }

  const app = createApp(url(ADEA_NAMES.app, ADEA_NAMES.app, port, ADEA_NAMES.database), {
    max: 1,
    connectionTimeout: 5,
  })
  try {
    const [row] = await app<{ role: string; database: string }[]>`
      select current_user as role, current_database() as database`
    console.log(`Connected as ${row.role} to ${row.database} on 127.0.0.1:${port}.`)
  } finally {
    await app.close()
  }

  for (const name of ['.env', '.env.local', '.dev.vars']) {
    const file = join(root, 'apps/web', name)
    if (!existsSync(file)) continue
    const before = readFileSync(file, 'utf8')
    const after = rewriteLocalUrls(before)
    if (after !== before) {
      writeFileSync(file, after)
      console.log(`Updated the local database URLs in apps/web/${name}.`)
    }
  }
}

if (import.meta.main) {
  const port = process.env.ADEA_POSTGRES_PORT || '55432'
  if (!/^\d{2,5}$/.test(port)) throw new Error('ADEA_POSTGRES_PORT must be a port number')
  try {
    await renameLocalDatabase({ port, root: resolve(import.meta.dirname, '../..') })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

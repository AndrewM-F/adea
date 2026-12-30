# Database environments and operations

Adea uses PostgreSQL hosted on Railway production. The verified database service, schema ownership, transport endpoints, certificate peer identity, and CA fingerprint are recorded in [Railway production readiness](evidence/railway-production-readiness.md).

## Environment topology

| Target                    | Database                            | Identity                                     |
| ------------------------- | ----------------------------------- | -------------------------------------------- |
| Production application    | `railway`, `app` schema             | Dedicated runtime role with DML, no DDL      |
| Production authentication | `railway`, `auth` schema            | Dedicated auth runtime role with DML, no DDL |
| Production migrations     | `railway`, `app` and `auth` schemas | `adea_prod_migration`                        |
| Local and CI tests        | Disposable sandbox PostgreSQL       | Synthetic independent roles and credentials  |

Production is the only persistent Railway environment. Never supply production credentials to test runners. Request data cannot select a database, schema owner, or connection URL.

## Role separation

The migration role owns only `app` and `auth`. It has no superuser, CREATEDB, CREATEROLE, replication, BYPASSRLS, inherited role memberships, or database-wide CREATE. PUBLIC has no privileges on the application schemas.

Runtime roles receive only required schema usage, table DML, sequence access, and function execution. They cannot create schema objects or inherit migration/admin roles. Administrative credentials are used only for approved provisioning and never serve application requests or migrations.

## Strict TLS

Production migrations do not use a public database route. Operator connections (migrations and auth schema initialization) go through Cloudflare Access: run `cloudflared access tcp --hostname pg-migrate.adea.dev --url 127.0.0.1:25432` and sign in as the owner when the browser opens. The tunnel forwards to `postgres.railway.internal:5432` over the Railway private network, so the production `DATABASE_MIGRATION_URL` names `127.0.0.1:25432`. TLS still runs end to end with Postgres: its authenticated peer identity is `postgres.railway.internal`, not the loopback address. The migration client validates the endpoint and the peer identity separately and loads the reviewed public CA from `.railway/production-postgres-ca.crt`. `factory/release` starts and stops the tunnel itself for the `web-db` step.

`packages/db/src/migration-target.ts` pins the database, role, endpoint, port, peer name, and DER CA fingerprint. Production `DATABASE_MIGRATION_URL` requires `sslmode=verify-full` and accepts no endpoint or TLS overrides. The driver receives explicit `{ca, servername, rejectUnauthorized: true}`. A TLS URL alone is insufficient evidence of the driver's effective verification policy.

## Migration workflow

The running version of octy.ink keeps serving while its database changes, so a change takes two merges: add the new shape first, and remove the old one in a later merge, once no released version reads it. `bun run lint` (`scripts/checks/check-migration-safety.ts`) refuses a new migration that drops, renames, retypes or empties something, requires a value the running version does not write, or cannot run in one transaction. When such a statement is safe now, say why in the file, on a line of its own: `-- safe-to-release: <reason>`.

1. Review the exact source head and additive SQL migrations.
2. Verify target identity, schema ownership, CA fingerprint, effective TLS, and runtime grants.
3. Run `bun run --cwd packages/db db:verify` with `DATABASE_MIGRATION_URL` from supported secure storage. It checks canonical migration history before applying and compares history after a deterministic rerun.
4. Initialize Better Auth through its separate operator command: plan first, then `bun run --cwd packages/auth schema-init -- --apply` with a migration URL whose single-schema search path is `auth`.
5. Verify runtime capabilities and schema readiness before application traffic uses new objects.

Production migrations run by themselves after a merge to `main`: the `octy-web-release` pipeline of `adea-ai/factory/test-suite` tries them on a disposable database, backs up production, applies them with `db:migrate` and checks the ledger before it deploys the code. The steps above are for a new database, or for a change by hand with the `web-db adea` step of the Local Release. No CI workflow in this repository reads the production `DATABASE_MIGRATION_URL`. Credentials must not enter repository files, command arguments, logs, receipts, or chat. The public CA certificate contains no private key or credential.

## Out-of-band index builds

The workspace-search trigram indexes are applied out of band, not by the migration runner, in three steps: a read-only preflight, a privileged extension install, and the table-owner builds.

```sh
psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-preflight.sql
psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-extension.sql
psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-indexes.sql
```

Every command needs `-X -v ON_ERROR_STOP=1`. A `psql` run without `ON_ERROR_STOP` prints an error, keeps going, and still exits 0, so a build that failed on every statement reads as a pass in a terminal and in CI logs; that is how a schema owner without database `CREATE`, and later a name clash, each produced ten or one errors and exit 0. `-X` ignores any `.psqlrc`, so a login file cannot change the search path, start a pager, or wrap the run in `BEGIN`.

The steps are split because the permissions are different. The preflight is read-only: no DDL, no writes, and it runs on any role that can connect and read the five tables, including a runtime role. It reports exact live rows and total size per indexed table, whether `pg_trgm` is available and installed, whether this role may install it, whether this role may build an index on each table, what actually holds each of the nine expected index names, any invalid index in `app`, and whether the migration journal records 0086. Use its row counts, not a guess, to decide how long a build will take. The extension step is the only privileged one: `create extension if not exists pg_trgm` needs `CREATE` on the database or a superuser, runs once, and is a no-op afterwards. The index step needs table ownership on `app.agents`, `app.artifacts`, `app.channels`, `app.projects` and `app.tasks`, plus USAGE on the schema `pg_trgm` was installed in (usually `public`), and no database-wide privilege. The file puts that schema on its own session's search path and stops before any build if the role has no USAGE on it, naming the grant. On production the migration role has no USAGE on `public`, so the index step runs as a superuser there; an index is owned by its table's owner either way, so the result is the same.

Do not add `-1` or `--single-transaction` to the index step, and do not run it inside `begin`/`commit`: `CREATE INDEX CONCURRENTLY` cannot run inside a transaction. Do not set a session `statement_timeout` or `lock_timeout` either; a timeout aborts a build part-way and leaves an invalid index behind.

They are deliberately not schema-of-record. `CREATE INDEX CONCURRENTLY` cannot run inside a transaction, and the migrator runs every statement of a migration in one transaction with `lock_timeout 5s` and `statement_timeout 120s`. A non-concurrent build of these indexes on `artifacts` or `tasks` can hold writes past that lock timeout. Migration 0086 declared them in that shape and was reverted.

The index step fails closed. `create index concurrently if not exists` matches on **name only**, so a same-named btree, an index on another column, or a predicate-less copy silently means no GIN index and, without verification, exit 0. The file therefore ends by reading `pg_index`, `pg_class`, `pg_am`, `pg_opclass` and `pg_get_indexdef`, and raises an exception naming every problem unless all nine indexes exist, are valid and ready, use GIN with `gin_trgm_ops` on the expected column, and carry the expected partial predicate; it also fails if any index in `app` is invalid. The message names the `drop index concurrently` that clears each problem, so read it rather than the shell's exit line only.

An `INVALID` index is the leftover of a failed concurrent build: the planner will not use it, `if not exists` skips it on the next run, and it does not repair itself. Confirm with `select indexrelid::regclass from pg_index where not indisvalid;`, clear each one with `drop index concurrently app.<index-name>;` (one index per statement), and run the index step again. Dropping an invalid index loses nothing: nothing reads it.

Search is correct without these indexes: they are an access path, so a workspace where the run has not happened yet answers more slowly, not wrongly. `db:check` and `db:generate` do not see them because they are not in the journal, so a later schema change to one of these tables will not re-create them; keep `packages/db/operations/` next to the columns it indexes.

Migration 0086 is removed on the journal, not on inference. Whether a target recorded 0086 is a question for the canonical journal, `app.__drizzle_migrations` (the `app` schema, not `drizzle`), and the preflight reports its last three rows and whether a row with `created_at = 1796840495817`, 0086's journal timestamp, is present. Confirm it directly with `select id, hash, created_at from app.__drizzle_migrations order by id desc limit 3;` before removing, assuming, or reversing anything about 0086 here or on a target. A missing `pg_trgm` and nine missing indexes are consistent with 0086 having run and prove nothing on their own: an install can fail, an index can be dropped, and the row is the record either way.

For a target that did record 0086, the recovery is a reviewed forward plan, not a blanket `drop extension`. The plan is to `drop index concurrently` each of the nine, then run the three steps above, which builds the same nine indexes with the verification that they are the expected shape. The extension can stay installed: it is a library of functions and operator classes, it adds no index, and dropping it is disruptive to anything else that uses it, so the extension decision is separate from the index decision. The ledger row is a third, separate change: 0086's row no longer matches a candidate migration, the migrator fails closed on it, and clearing it is its own reviewed database change. Get the whole plan reviewed before running any of it on a persistent target.

## Runtime routing and freshness

The Worker uses Cloudflare Hyperdrive for application queries. Verify its exact origin, database, runtime role, TLS policy, and cache-disabled setting by provider readback. Authentication, session, and permission reads must observe current authority. ORM cache configuration does not establish Hyperdrive's query-cache setting.

The auth service reads separate runtime configuration: `AUTH_BASE_URL`, `AUTH_SECRET`, `AUTH_DATABASE_URL`, and `AUTH_TRUSTED_ORIGINS`. Verification and reset delivery must be configured; keep verification enabled. Secrets Store bindings resolve lazily, so a successful build or deployment does not prove a binding resolves or login works.

## Backup and recovery

Use Railway-supported backup/restore or a reviewed forward migration. Preserve exact source and schema compatibility evidence before a restore. Routine application rollback does not reverse applied SQL. A disposable restore rehearsal uses synthetic data and independent credentials.

## Acceptance

[Fresh PostgreSQL acceptance](./guides/fresh-postgres-acceptance.md) covers synthetic account lifecycle and test cleanup. Production acceptance separately verifies effective bindings, strict TLS, least privilege, private runtime connectivity, schema readiness, verification/reset delivery, web/desktop PKCE, origin and CSRF refusal, refresh, logout, and revocation.

A liveness response does not prove database readiness or login acceptance. Start cost observation only after the verified cutover.

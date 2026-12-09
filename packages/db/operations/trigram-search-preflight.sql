-- Trigram search indexes, step 1 of 3: read-only preflight.
--
-- WHAT THIS IS
--   Workspace search matches a name, title, filename or objective with `ilike('%query%')`. A
--   leading wildcard cannot use a btree, so each of those reads scans the table without the
--   indexes in `trigram-search-indexes.sql`: nine GIN `pg_trgm` indexes, the access path for that
--   read. They are an operational step, not schema-of-record, because the migrator runs a
--   migration's statements in one transaction with `lock_timeout 5s` and `statement_timeout 120s`,
--   `CREATE INDEX CONCURRENTLY` refuses to run inside a transaction, and a non-concurrent build on
--   `artifacts` or `tasks` can hold writes past that lock timeout. Migration 0086 declared them in
--   that shape and was reverted.
--
--   This file is the first step. It changes nothing: no DDL and no writes, not even a temporary
--   table. Run it against the target, read the answer, then run the two build steps.
--
-- HOW TO RUN
--   psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-preflight.sql
--
--   `-X` ignores any `.psqlrc`, so a login file cannot change the search path, start a pager or
--   wrap the run in `BEGIN`. `-v ON_ERROR_STOP=1` makes the first error stop the run and set a
--   non-zero exit status. Without it `psql` prints an error and still exits 0, so a failed
--   statement reads as a pass in a terminal and in CI logs.
--
-- ROLE AND PERMISSION
--   Read-only. Needs CONNECT, SELECT on the five tables (the row counts are exact, so each table is
--   read once) and catalog read. It needs no write privilege, no table ownership, no `CREATE` on
--   the database and no superuser; a read-only runtime role can run it.
--
-- WHAT IT REPORTS
--   1. The connection: role, superuser flag, server version, database size.
--   2. Whether `pg_trgm` is available on this server, whether it is installed, and whether this
--      role may install it (`CREATE` on the database, or superuser).
--   3. Live rows and total size per indexed table, its owner, and whether this role may build an
--      index on it. This is the number that decides how long a build will take and do I/O.
--   4. For each of the nine expected index names: absent, or what actually holds that name -
--      access method, operator classes, validity and partial predicate - with a verdict. A name
--      already taken by something that is not the expected index is the case that bites:
--      `CREATE INDEX CONCURRENTLY IF NOT EXISTS` matches on name only, builds nothing and would
--      otherwise exit 0 over a missing GIN index.
--   5. Any INVALID index in `app`, left behind by an earlier failed concurrent build.
--   6. Whether this database has the canonical drizzle journal (`app.__drizzle_migrations`), its
--      last rows, and whether it records migration 0086 (`created_at` 1796840495817).
--
--   A local or test database that never ran the migrator has no `app.__drizzle_migrations`; that
--   is reported as an absence, not an error. The journal is the only authority on whether 0086 was
--   applied. A missing extension and missing indexes are evidence, not a journal read, and a
--   target that recorded 0086 needs a reviewed forward plan. See docs/database-operations.md.

-- ---------------------------------------------------------------------------------------------
-- 1. Connection.
-- ---------------------------------------------------------------------------------------------

select
  current_database() as database_name,
  current_user as role,
  coalesce((select rolsuper from pg_roles where rolname = current_user), false) as role_is_superuser,
  current_setting('server_version') as server_version,
  pg_size_pretty(pg_database_size(current_database())) as database_size;

-- ---------------------------------------------------------------------------------------------
-- 2. The extension. Available but not installed on the production server as of this writing; that
--    is why installing it is its own privileged step (`trigram-search-extension.sql`) and not part
--    of the index builds.
-- ---------------------------------------------------------------------------------------------

select
  exists (select 1 from pg_available_extensions where name = 'pg_trgm') as pg_trgm_available,
  exists (select 1 from pg_extension where extname = 'pg_trgm') as pg_trgm_installed,
  has_database_privilege(current_database(), 'CREATE') as role_has_database_create,
  has_database_privilege(current_database(), 'CREATE')
    or coalesce((select rolsuper from pg_roles where rolname = current_user), false)
    as role_may_install_pg_trgm;

-- ---------------------------------------------------------------------------------------------
-- 3. The five indexed tables: exact live rows, total size, owner, and whether this role may build
--    an index on each. `role_may_build_index` is false for a role that is not the owner and not a
--    member of the owning role, which is the permission the index step needs.
-- ---------------------------------------------------------------------------------------------

with live_rows (table_name, live_rows) as (
  select 'app.projects'::text, count(*) from app.projects
  union all
  select 'app.channels', count(*) from app.channels
  union all
  select 'app.agents', count(*) from app.agents
  union all
  select 'app.tasks', count(*) from app.tasks
  union all
  select 'app.artifacts', count(*) from app.artifacts
)
select
  c.oid::regclass::text as table_name,
  l.live_rows,
  pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
  pg_get_userbyid(c.relowner) as owner,
  pg_has_role(current_user, c.relowner, 'USAGE') as role_may_build_index
from live_rows as l
join pg_class as c on c.oid = l.table_name::regclass
order by pg_total_relation_size(c.oid) desc;

-- ---------------------------------------------------------------------------------------------
-- 4. The nine expected index names, as they are on this database right now. `verdict` is the
--    column to read: anything other than `ok` or `absent` is a blocker for the build step, and the
--    build step's own verification would fail on it after spending the time to build eight others.
-- ---------------------------------------------------------------------------------------------

with expected (index_name, table_name, column_name, partial_column) as (
  values
    ('agents_name_trgm_idx', 'agents', 'name', 'lifecycle_state'),
    ('agents_role_summary_trgm_idx', 'agents', 'role_summary', 'lifecycle_state'),
    ('artifacts_filename_trgm_idx', 'artifacts', 'filename', 'deletion_state'),
    ('artifacts_media_type_trgm_idx', 'artifacts', 'media_type', 'deletion_state'),
    ('channels_title_trgm_idx', 'channels', 'title', 'lifecycle_state'),
    ('projects_name_trgm_idx', 'projects', 'name', 'lifecycle_state'),
    ('projects_icon_key_trgm_idx', 'projects', 'icon_key', 'lifecycle_state'),
    ('tasks_title_trgm_idx', 'tasks', 'title', null),
    ('tasks_objective_trgm_idx', 'tasks', 'objective', null)
),
expected_predicate as (
  select
    e.index_name,
    e.table_name,
    e.column_name,
    'app.' || e.table_name || ' (' || e.column_name || ')' as expected_on,
    case
      when e.partial_column is null then null
      else (
        select format('(%s = %L::%s)', a.attname, 'active', a.atttypid::regtype)
        from pg_attribute as a
        where a.attrelid = to_regclass('app.' || e.table_name)
          and a.attname = e.partial_column
          and not a.attisdropped
      )
    end as expected_predicate
  from expected as e
)
select
  e.index_name,
  e.expected_on,
  e.expected_predicate,
  c.oid is not null as index_name_present,
  i.indexrelid is not null as is_an_index,
  am.amname as access_method,
  (
    select string_agg(o.opcname, ', ' order by k)
    from generate_series(0, coalesce(i.indnkeyatts, 1) - 1) as k
    join pg_opclass as o on o.oid = i.indclass[k]
  ) as opclasses,
  i.indisvalid,
  i.indisready,
  pg_get_expr(i.indpred, i.indrelid) as actual_predicate,
  case
    when c.oid is null then 'absent'
    when i.indexrelid is null then 'BLOCKER: a relation that is not an index holds this name'
    when i.indrelid <> to_regclass('app.' || e.table_name) then 'BLOCKER: wrong table'
    when am.amname <> 'gin' then 'BLOCKER: not a GIN index (access method ' || am.amname || ')'
    when not i.indisvalid then 'BLOCKER: INVALID index from a failed build'
    when not i.indisready then 'BLOCKER: index is not ready'
    when i.indnkeyatts <> 1 then 'BLOCKER: not a single-column index'
    when pg_get_indexdef(c.oid, 1, false) is distinct from e.column_name
      then 'BLOCKER: index is on a different column'
    when (
      select array_agg(o.opcname::text order by k)
      from generate_series(0, i.indnkeyatts - 1) as k
      join pg_opclass as o on o.oid = i.indclass[k]
    ) is distinct from array['gin_trgm_ops']::text[]
      then 'BLOCKER: wrong operator class'
    when e.expected_predicate is null and i.indpred is not null
      then 'BLOCKER: unexpected partial predicate'
    when e.expected_predicate is not null
      and pg_get_expr(i.indpred, i.indrelid) is distinct from e.expected_predicate
      then 'BLOCKER: wrong partial predicate'
    else 'ok'
  end as verdict,
  pg_get_indexdef(c.oid) as actual_definition
from expected_predicate as e
left join pg_class as c
  on c.relnamespace = 'app'::regnamespace and c.relname = e.index_name
left join pg_index as i on i.indexrelid = c.oid
left join pg_am as am on am.oid = c.relam
order by e.index_name;

-- ---------------------------------------------------------------------------------------------
-- 5. Any INVALID index in `app`, whatever its name. A failed concurrent build leaves one behind,
--    `if not exists` then skips it on the next run, and the planner will not use it. Must return
--    no rows before the build step; clear each one with `drop index concurrently app.<name>;`,
--    which is not a write to any table.
-- ---------------------------------------------------------------------------------------------

select
  i.indexrelid::regclass as invalid_index,
  i.indrelid::regclass as table_name,
  pg_get_indexdef(i.indexrelid) as definition
from pg_index as i
join pg_class as c on c.oid = i.indexrelid
where not i.indisvalid
  and c.relnamespace = 'app'::regnamespace
order by 1;

-- ---------------------------------------------------------------------------------------------
-- 6. The canonical migration journal. Migration 0086's ledger row is identified by its journal
--    timestamp, 1796840495817 (`meta/_journal.json` entry 86 before the revert). The journal, not
--    this database's extension or index state, is the record of whether 0086 ran here.
--
--    The table lives in the `app` schema in this repository (`app.__drizzle_migrations`), and a
--    database that never ran the migrator does not have it at all, so the query is guarded with
--    psql's `\gset` / `\if` rather than left to fail.
-- ---------------------------------------------------------------------------------------------

select to_regclass('app.__drizzle_migrations') is not null as journal_present \gset

\if :journal_present
select id, hash, created_at from app.__drizzle_migrations order by id desc limit 3;

select
  count(*) filter (where created_at = 1796840495817) as rows_recording_0086,
  count(*) as journal_rows,
  now() as checked_at
from app.__drizzle_migrations;
\else
select
  'app.__drizzle_migrations is absent: the drizzle migrator has never run against this database'
    as journal;
\endif

-- If rows_recording_0086 is above zero, this database recorded 0086: it may already hold the
-- extension and some or all of the nine indexes, and 0086 must not be assumed unapplied. Follow
-- the forward plan in docs/database-operations.md, reviewed first, rather than dropping the
-- extension.

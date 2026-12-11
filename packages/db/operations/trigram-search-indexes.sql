-- Trigram search indexes, step 3 of 3: the table-owner builds, with fail-closed verification.
--
-- WHAT THIS IS
--   Workspace search matches a name, title, filename or objective with `ilike('%query%')`. A leading
--   wildcard cannot use a btree, so each of those reads scans the table without these nine GIN
--   `pg_trgm` indexes, which are the access path for that read. They are an operational step, not
--   schema-of-record: the migrator runs a migration in one transaction with `lock_timeout 5s` and
--   `statement_timeout 120s`, `CREATE INDEX CONCURRENTLY` refuses to run inside a transaction, and
--   a non-concurrent build on `artifacts` or `tasks` can hold writes past that lock timeout.
--   Migration 0086 declared them in that shape and was reverted.
--
-- ORDER
--   1. trigram-search-preflight.sql   (read-only: measure and inspect the target)
--   2. trigram-search-extension.sql   (once, by a role with CREATE on the database)
--   3. this file                      (by the table owner)
--
-- HOW TO RUN
--   psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-indexes.sql
--
--   `-X` ignores any `.psqlrc`, so a login file cannot change the search path, start a pager or
--   wrap the run in `BEGIN`. `-v ON_ERROR_STOP=1` makes the first error stop the run and set a
--   non-zero exit status. Without it `psql` prints an error and still exits 0, so a failed build
--   reads as a pass in a terminal and in CI logs.
--
--   Needs autocommit: never add `-1` or `--single-transaction`, and do not run this inside
--   `begin`/`commit`. Every statement must reach the server on its own, or the concurrent builds
--   fail with "CREATE INDEX CONCURRENTLY cannot run inside a transaction block". Do not set a
--   session `statement_timeout` or `lock_timeout`: a timeout aborts a build half-way and leaves an
--   INVALID index behind.
--
-- ROLE AND PERMISSION
--   Needs table ownership on app.agents, app.artifacts, app.channels, app.projects and app.tasks
--   (or membership in the role that owns them). It needs no `CREATE` on the database and never
--   touches the extension: `pg_trgm` must already be installed by step 2. With the extension in
--   the same file, an index-only run failed on a privilege the build does not need - and without
--   `ON_ERROR_STOP` it printed ten errors and still exited 0.
--
--   It also needs USAGE on the schema `pg_trgm` lives in, to use `gin_trgm_ops`. The file puts that
--   schema on the session's search path itself and fails before any build when the role lacks
--   USAGE. On production the migration role has none on `public`, so run this step as a superuser
--   there: an index is always owned by its table's owner, so the result is identical.
--
-- IDEMPOTENT AND FAIL-CLOSED
--   Every index uses `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, so a re-run of a complete build is a
--   no-op. That clause matches on name only, which is a trap: if something else already holds one
--   of these names - a btree, a different column, a predicate-less copy - the build is skipped,
--   nothing says so, and a script that only printed a report would exit 0 with a missing GIN index.
--   The verification block that follows the builds reads pg_index, pg_class, pg_am, pg_opclass and
--   pg_get_indexdef and raises an exception, naming every problem and the `drop index concurrently`
--   that clears it, unless all nine indexes exist, are valid and ready, use GIN with gin_trgm_ops
--   on the expected column, and carry the expected partial predicate. It also fails if any index in
--   `app` is left INVALID by a failed concurrent build. The block reads catalogs only; it writes
--   nothing.
--
-- EXPECTED EFFECT
--   Nine GIN trigram indexes: app.agents (name, role_summary), app.artifacts (filename,
--   media_type), app.channels (title), app.projects (name, icon_key) and app.tasks (title,
--   objective). Concurrent builds hold no write-blocking lock, and they are not free: each one
--   scans its table twice, so run the preflight first to see how much work that is. Search keeps
--   working while they build, and search works without them at all, just slower.

-- ---------------------------------------------------------------------------------------------
-- 1. The nine indexes. One statement each, concurrent, so nothing waits on a write lock and no
--    write waits on the build. These are the names, columns and partial predicates migration 0086
--    declared; the verification below is what makes them the required shape, not the hope that
--    `if not exists` created them.
--
--    `gin_trgm_ops` is resolved through the search path, from the schema `pg_trgm` was installed
--    in (usually `public`). A table-owner role whose search path is `app, auth`, or that has no
--    USAGE on that schema, fails the first build with `operator class "gin_trgm_ops" does not exist
--    for access method "gin"`. So before any build: fail closed unless this role may use the
--    extension's schema, then put that schema on the search path for this session only.
-- ---------------------------------------------------------------------------------------------

do $$
declare
  ext_schema text;
begin
  select n.nspname into ext_schema
  from pg_extension as e
  join pg_namespace as n on n.oid = e.extnamespace
  where e.extname = 'pg_trgm';

  if ext_schema is null then
    raise exception 'pg_trgm is not installed. Run trigram-search-extension.sql first.';
  end if;

  if not has_schema_privilege(current_user, ext_schema, 'USAGE') then
    raise exception
      'Role % has no USAGE on schema %, where pg_trgm lives, so gin_trgm_ops cannot be used. '
      'Run this step as a superuser (indexes are still owned by the table owner), or grant it: '
      'grant usage on schema % to %;',
      current_user, ext_schema, quote_ident(ext_schema), quote_ident(current_user);
  end if;
end
$$;

select format('set search_path = app, %I', n.nspname)
from pg_extension as e
join pg_namespace as n on n.oid = e.extnamespace
where e.extname = 'pg_trgm'
\gexec

create index concurrently if not exists agents_name_trgm_idx
  on app.agents using gin (name gin_trgm_ops)
  where lifecycle_state = 'active';

create index concurrently if not exists agents_role_summary_trgm_idx
  on app.agents using gin (role_summary gin_trgm_ops)
  where lifecycle_state = 'active';

create index concurrently if not exists artifacts_filename_trgm_idx
  on app.artifacts using gin (filename gin_trgm_ops)
  where deletion_state = 'active';

create index concurrently if not exists artifacts_media_type_trgm_idx
  on app.artifacts using gin (media_type gin_trgm_ops)
  where deletion_state = 'active';

create index concurrently if not exists channels_title_trgm_idx
  on app.channels using gin (title gin_trgm_ops)
  where lifecycle_state = 'active';

create index concurrently if not exists projects_name_trgm_idx
  on app.projects using gin (name gin_trgm_ops)
  where lifecycle_state = 'active';

create index concurrently if not exists projects_icon_key_trgm_idx
  on app.projects using gin (icon_key gin_trgm_ops)
  where lifecycle_state = 'active';

-- Tasks have no lifecycle or deletion column: the search reads every Task in the workspace.
create index concurrently if not exists tasks_title_trgm_idx
  on app.tasks using gin (title gin_trgm_ops);

create index concurrently if not exists tasks_objective_trgm_idx
  on app.tasks using gin (objective gin_trgm_ops);

-- ---------------------------------------------------------------------------------------------
-- 2. Fail-closed verification. `create index concurrently if not exists` matched on name only, so
--    the names existing proves nothing. Every requirement below is read from the catalog, and every
--    failure is collected so one exception lists all of them, not just the first.
--
--    The expected partial predicate is built from the table's own column type:
--    `(lifecycle_state = 'active'::app.agent_lifecycle_state)` for an enum, and the enum's
--    schema-qualified name comes from the catalog rather than from this text, so an enum rename is
--    a mismatch that stops the run instead of a silently different predicate. `pg_get_expr` is the
--    server's own rendering, and it qualifies names the same way.
-- ---------------------------------------------------------------------------------------------

do $$
declare
  expected record;
  info record;
  expected_predicate text;
  remediation text;
  problems text[] := array[]::text[];
begin
  for expected in
    select *
    from (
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
    ) as e (index_name, table_name, column_name, partial_column)
    order by e.index_name
  loop
    expected_predicate := null;
    if expected.partial_column is not null then
      select format('(%s = %L::%s)', a.attname, 'active', a.atttypid::regtype)
      into expected_predicate
      from pg_attribute as a
      where a.attrelid = to_regclass('app.' || expected.table_name)
        and a.attname = expected.partial_column
        and not a.attisdropped;

      if expected_predicate is null then
        problems := problems || format(
          'app.%s: expected predicate column app.%s.%s does not exist, so the required definition '
          'cannot be checked. Review the partial predicate against the current schema.',
          expected.index_name, expected.table_name, expected.partial_column
        );
        continue;
      end if;
    end if;

    select
      c.oid as index_oid,
      c.relkind,
      i.indexrelid is not null as is_index,
      i.indrelid,
      i.indisvalid,
      i.indisready,
      i.indnkeyatts,
      am.amname as access_method,
      pg_get_indexdef(c.oid) as definition,
      pg_get_indexdef(c.oid, 1, false) as key_definition,
      pg_get_expr(i.indpred, i.indrelid) as predicate,
      (
        select array_agg(o.opcname::text order by k)
        from generate_series(0, greatest(coalesce(i.indnkeyatts, 1), 1) - 1) as k
        join pg_opclass as o on o.oid = i.indclass[k]
      ) as opclasses
    into info
    from (select 1) as one
    left join pg_class as c
      on c.relnamespace = 'app'::regnamespace and c.relname = expected.index_name
    left join pg_index as i on i.indexrelid = c.oid
    left join pg_am as am on am.oid = c.relam;

    remediation := format(
      ' Clear it with `drop index concurrently app.%s;` and run this file again.',
      expected.index_name
    );

    if info.index_oid is null then
      problems := problems ||
        format(
          'app.%s does not exist: the build did not create it (expected on app.%s (%s)).%s',
          expected.index_name, expected.table_name, expected.column_name, remediation
        );
      continue;
    end if;

    if not info.is_index then
      problems := problems ||
        format(
          'app.%s exists but is relkind ''%s'', not an index, so CREATE INDEX CONCURRENTLY IF NOT '
          'EXISTS skipped the build.%s',
          expected.index_name, info.relkind, remediation
        );
      continue;
    end if;

    if info.indrelid is distinct from to_regclass('app.' || expected.table_name) then
      problems := problems ||
        format(
          'app.%s is on %s, not app.%s.%s',
          expected.index_name, info.indrelid::regclass, expected.table_name, remediation
        );
    end if;

    if info.access_method is distinct from 'gin' then
      problems := problems ||
        format(
          'app.%s is a %s index, not GIN, so it is not a trigram index at all and the name blocked '
          'the build.%s',
          expected.index_name, info.access_method, remediation
        );
    end if;

    if not info.indisvalid then
      problems := problems ||
        format(
          'app.%s is INVALID: an earlier concurrent build failed, the planner will not use it, and '
          'IF NOT EXISTS skips it.%s',
          expected.index_name, remediation
        );
    end if;

    if not info.indisready then
      problems := problems ||
        format(
          'app.%s is not ready (indisready is false): a concurrent build is still in progress or '
          'was interrupted.%s',
          expected.index_name, remediation
        );
    end if;

    if info.indnkeyatts is distinct from 1 then
      problems := problems ||
        format(
          'app.%s has %s key columns, not 1.%s',
          expected.index_name, info.indnkeyatts, remediation
        );
    end if;

    if info.key_definition is distinct from expected.column_name then
      problems := problems ||
        format(
          'app.%s is on `%s`, not on `%s`.%s',
          expected.index_name, info.key_definition, expected.column_name, remediation
        );
    end if;

    if info.opclasses is distinct from array['gin_trgm_ops']::text[] then
      problems := problems ||
        format(
          'app.%s uses operator class(es) %s, not gin_trgm_ops.%s',
          expected.index_name, coalesce(info.opclasses::text, '(none)'), remediation
        );
    end if;

    if expected_predicate is null then
      if info.predicate is not null then
        problems := problems ||
          format(
            'app.%s carries the predicate %s but must be a full-table index.%s',
            expected.index_name, info.predicate, remediation
          );
      end if;
    elsif info.predicate is distinct from expected_predicate then
      problems := problems ||
        format(
          'app.%s carries the predicate %s, not %s.%s',
          expected.index_name,
          coalesce(info.predicate, '(none)'),
          expected_predicate,
          remediation
        );
    end if;
  end loop;

  -- A failed concurrent build leaves its index INVALID in the schema, including for an index this
  -- file does not own. It is dead weight and a re-run cannot repair it, so it fails the run.
  for info in
    select c.relname as index_name, i.indrelid::regclass as table_name
    from pg_index as i
    join pg_class as c on c.oid = i.indexrelid
    where not i.indisvalid
      and c.relnamespace = 'app'::regnamespace
    order by 1
  loop
    problems := problems ||
      format(
        'app.%s on %s is INVALID, so the schema is not clean after this run. Clear it with '
        '`drop index concurrently app.%s;` and run this file again.',
        info.index_name, info.table_name, info.index_name
      );
  end loop;

  if cardinality(problems) > 0 then
    raise exception
      'Trigram search index verification failed with % problem(s):%',
      cardinality(problems),
      e'\n  - ' || array_to_string(problems, e'\n  - ');
  end if;

  raise notice
    'Verified: all nine trigram search indexes are present, ready and valid, GIN on gin_trgm_ops, '
    'on the expected column and with the expected predicate, and no index in app is invalid.';
end
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Statistics for the new access paths. ANALYZE runs after the verification, so a broken set is
--    reported without paying for this, and it is not a substitute for the planner's own autovacuum
--    statistics on a busy table.
-- ---------------------------------------------------------------------------------------------

analyze app.agents;
analyze app.artifacts;
analyze app.channels;
analyze app.projects;
analyze app.tasks;

-- ---------------------------------------------------------------------------------------------
-- 4. What was built. Informational: the verification above is what decides success.
-- ---------------------------------------------------------------------------------------------

select
  t.relname as table_name,
  c.relname as index_name,
  i.indisvalid,
  i.indisready,
  pg_size_pretty(pg_total_relation_size(c.oid)) as index_size,
  pg_get_indexdef(c.oid) as definition
from pg_index as i
join pg_class as c on c.oid = i.indexrelid
join pg_class as t on t.oid = i.indrelid
where c.relnamespace = 'app'::regnamespace
  and c.relname in (
    'agents_name_trgm_idx',
    'agents_role_summary_trgm_idx',
    'artifacts_filename_trgm_idx',
    'artifacts_media_type_trgm_idx',
    'channels_title_trgm_idx',
    'projects_name_trgm_idx',
    'projects_icon_key_trgm_idx',
    'tasks_title_trgm_idx',
    'tasks_objective_trgm_idx'
  )
order by t.relname, c.relname;

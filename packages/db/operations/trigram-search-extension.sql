-- Trigram search indexes, step 2 of 3: install `pg_trgm`. Run once per database.
--
-- WHAT THIS IS
--   Workspace search matches a name, title, filename or objective with `ilike('%query%')`, and the
--   nine GIN indexes in `trigram-search-indexes.sql` need the `gin_trgm_ops` operator class that
--   `pg_trgm` provides. Creating an extension is a database-level operation, so it is split from
--   the index builds: the role that may install an extension is not the role that owns the tables,
--   and mixing them made an index-only run fail on a permission it does not need.
--
--   `pg_trgm` is available on the production server and is not installed there as of this writing.
--   `if not exists` makes a re-run a no-op, so it is safe to run again.
--
-- HOW TO RUN
--   psql -X -v ON_ERROR_STOP=1 -f packages/db/operations/trigram-search-extension.sql
--
--   `-X` ignores any `.psqlrc`, so a login file cannot change the search path, start a pager or
--   wrap the run in `BEGIN`. `-v ON_ERROR_STOP=1` makes the first error stop the run and set a
--   non-zero exit status. Without it `psql` prints an error and still exits 0: a role without the
--   privilege prints `permission denied to create extension` and the run looks like a pass.
--
-- ROLE AND PERMISSION
--   Needs `CREATE` on the database (or a superuser). Check the preflight's `role_may_install_pg_trgm`
--   column, then run this as such a role - once, before the index builds. It does not need table
--   ownership, and the index step does not need this privilege.
--
--   Leaving the extension installed is harmless: it is a library of functions and operator
--   classes, it adds no index and no data of its own, and nothing depends on it until an index
--   uses it. Do not drop it to "undo" a recorded migration (see docs/database-operations.md).
--
-- TRANSACTIONS
--   Do not add `-1` or `--single-transaction`. The statement below does not need a transaction, and
--   the index step must not run inside one at all.

create extension if not exists pg_trgm;

-- Post-check: the statement above is a no-op when the extension is already present, so confirm the
-- end state instead of trusting the absence of an error.

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_trgm') then
    raise exception
      'pg_trgm is still not installed after CREATE EXTENSION IF NOT EXISTS pg_trgm. The role % '
      'needs CREATE on database % or superuser, and the extension must appear in '
      'pg_available_extensions. Run packages/db/operations/trigram-search-preflight.sql to see '
      'which of those is missing.',
      current_user, current_database();
  end if;
end
$$;

select
  e.extname as extension,
  e.extversion as version,
  n.nspname as installed_in_schema
from pg_extension as e
join pg_namespace as n on n.oid = e.extnamespace
where e.extname = 'pg_trgm';

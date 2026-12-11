CREATE ROLE adea_local_migration
  LOGIN
  PASSWORD 'adea_local_migration'
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOREPLICATION
  NOBYPASSRLS;

CREATE ROLE adea_local_app
  LOGIN
  PASSWORD 'adea_local_app'
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOREPLICATION
  NOBYPASSRLS;

GRANT CONNECT ON DATABASE adea TO adea_local_app, adea_local_migration;
GRANT CREATE ON DATABASE adea TO adea_local_migration;

SET ROLE adea_local_migration;
CREATE SCHEMA app;
GRANT USAGE ON SCHEMA app TO adea_local_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO adea_local_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO adea_local_app;
RESET ROLE;

ALTER ROLE adea_local_app IN DATABASE adea SET search_path = app, public;
ALTER ROLE adea_local_migration IN DATABASE adea SET search_path = app, public;
-- Product reads are short OLTP statements; JIT compilation cost more than it saved (#370).
-- Production sets the same on adea_prod_app.
ALTER ROLE adea_local_app IN DATABASE adea SET jit = off;

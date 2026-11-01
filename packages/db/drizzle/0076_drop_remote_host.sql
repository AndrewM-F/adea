-- The self-hosted server registration and the reserved cloud location are gone: every machine, a
-- desktop or a headless `adea serve`, pairs as a `local_device` from its own signed-in session, and
-- every task attempt runs on one of them (#188). This drops the `remote_host` runtime node kind, the
-- `remote_host` and `agent_hq_cloud` task execution locations, the one-time exchange credentials
-- that registration used, and makes an attempt's runtime node required. Andrew approved deleting
-- the rows that still use them (2026-11-01): the lock keeps a writer from adding one between the
-- delete and the change, and the deletes run in dependency order. Retention receipts and task
-- attempts reference runtime nodes without cascading, so they go first; a remote_host node's keys
-- and challenges cascade with it; the exchange credentials go with their table. Attempts on a
-- local_device node and every other row stay.
LOCK TABLE "app"."runtime_nodes", "app"."runtime_node_challenges", "app"."runtime_node_exchange_credentials", "app"."task_execution_attempts", "app"."retention_cleanup_receipts" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DELETE FROM "app"."retention_cleanup_receipts" WHERE "runtime_node_id" IN (SELECT "id" FROM "app"."runtime_nodes" WHERE "kind" = 'remote_host');--> statement-breakpoint
DELETE FROM "app"."task_execution_attempts"
  WHERE "location_kind" <> 'local_device'
    OR "runtime_node_id" IS NULL
    OR "runtime_node_id" IN (SELECT "id" FROM "app"."runtime_nodes" WHERE "kind" = 'remote_host');--> statement-breakpoint
DELETE FROM "app"."runtime_nodes" WHERE "kind" = 'remote_host';--> statement-breakpoint
DELETE FROM "app"."runtime_node_challenges" WHERE "kind" = 'remote_host';--> statement-breakpoint
DROP TABLE "app"."runtime_node_exchange_credentials";--> statement-breakpoint
ALTER TABLE "app"."task_execution_attempts" DROP CONSTRAINT "task_execution_attempts_node_matches_location";--> statement-breakpoint
ALTER TABLE "app"."runtime_node_challenges" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "app"."runtime_nodes" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "app"."runtime_node_kind";--> statement-breakpoint
CREATE TYPE "app"."runtime_node_kind" AS ENUM('local_device');--> statement-breakpoint
ALTER TABLE "app"."runtime_node_challenges" ALTER COLUMN "kind" SET DATA TYPE "app"."runtime_node_kind" USING "kind"::"app"."runtime_node_kind";--> statement-breakpoint
ALTER TABLE "app"."runtime_nodes" ALTER COLUMN "kind" SET DATA TYPE "app"."runtime_node_kind" USING "kind"::"app"."runtime_node_kind";--> statement-breakpoint
ALTER TABLE "app"."task_execution_attempts" ALTER COLUMN "location_kind" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "app"."task_execution_location_kind";--> statement-breakpoint
CREATE TYPE "app"."task_execution_location_kind" AS ENUM('local_device');--> statement-breakpoint
ALTER TABLE "app"."task_execution_attempts" ALTER COLUMN "location_kind" SET DATA TYPE "app"."task_execution_location_kind" USING "location_kind"::"app"."task_execution_location_kind";--> statement-breakpoint
ALTER TABLE "app"."task_execution_attempts" ALTER COLUMN "runtime_node_id" SET NOT NULL;
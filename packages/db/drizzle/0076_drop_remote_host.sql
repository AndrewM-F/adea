-- The self-hosted server registration and the reserved cloud location are gone: every machine, a
-- desktop or a headless `adea serve`, pairs as a `local_device` from its own signed-in session, and
-- every task attempt runs on one of them (#188). This drops the `remote_host` runtime node kind, the
-- `remote_host` and `agent_hq_cloud` task execution locations, the one-time exchange credentials
-- that registration used, and makes an attempt's runtime node required. It deletes no row: if any
-- remote_host node or challenge, any attempt that is not on a machine, or any exchange credential
-- exists, it stops before changing anything and an operator decides what happens to those rows
-- first. The locks keep a writer from adding one between the count and the change.
LOCK TABLE "app"."runtime_nodes", "app"."runtime_node_challenges", "app"."runtime_node_exchange_credentials", "app"."task_execution_attempts" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  nodes bigint;
  challenges bigint;
  credentials bigint;
  attempts bigint;
BEGIN
  SELECT count(*) INTO nodes FROM "app"."runtime_nodes" WHERE "kind" = 'remote_host';
  SELECT count(*) INTO challenges FROM "app"."runtime_node_challenges" WHERE "kind" = 'remote_host';
  SELECT count(*) INTO credentials FROM "app"."runtime_node_exchange_credentials";
  SELECT count(*) INTO attempts FROM "app"."task_execution_attempts"
    WHERE "location_kind" <> 'local_device' OR "runtime_node_id" IS NULL;
  IF nodes + challenges + credentials + attempts > 0 THEN
    RAISE EXCEPTION 'remote host or cloud rows remain (runtime_nodes %, runtime_node_challenges %, runtime_node_exchange_credentials %, task_execution_attempts %); decide what to do with them before dropping remote_host and agent_hq_cloud', nodes, challenges, credentials, attempts;
  END IF;
END
$$;--> statement-breakpoint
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
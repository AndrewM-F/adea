-- The legacy content-replica substrate (agent_hq_e2ee_sync, local_authority and
-- self_hosted_authority ciphertext rows) has no writer or reader left, and nothing references the
-- table. Dropping it deletes whatever rows it still holds (Andrew approved deleting existing rows,
-- 2026-11-01). content_refs stays.
DROP TABLE "app"."content_replicas";--> statement-breakpoint
DROP TYPE "app"."content_replica_availability";--> statement-breakpoint
DROP TYPE "app"."content_replica_kind";

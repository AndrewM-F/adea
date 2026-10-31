-- The legacy content-replica substrate (agent_hq_e2ee_sync, local_authority and
-- self_hosted_authority ciphertext rows) has no writer or reader left. The table is dropped only
-- while it is empty: this migration never deletes a replica row. If any row exists it stops before
-- changing anything, and an operator decides what happens to those rows first. The lock keeps a
-- writer from adding one between the count and the drop. content_refs stays.
LOCK TABLE "app"."content_replicas" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  remaining bigint;
BEGIN
  SELECT count(*) INTO remaining FROM "app"."content_replicas";
  IF remaining > 0 THEN
    RAISE EXCEPTION 'content_replicas still holds % rows; decide what to do with them before dropping the table', remaining;
  END IF;
END
$$;--> statement-breakpoint
DROP TABLE "app"."content_replicas";--> statement-breakpoint
DROP TYPE "app"."content_replica_availability";--> statement-breakpoint
DROP TYPE "app"."content_replica_kind";

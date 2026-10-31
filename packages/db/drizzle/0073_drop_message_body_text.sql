-- Plaintext bodies are dropped only once none remain, so this migration never loses a message: a
-- row whose body is still text has not been sealed by the primary device's re-seal (0071), and the
-- migration stops before changing anything. The lock keeps a writer from adding one between the
-- count and the drop. Operators run the read-only checks in docs/content-encryption-drop.md first.
LOCK TABLE "app"."messages" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  unsealed bigint;
BEGIN
  SELECT count(*) INTO unsealed FROM "app"."messages" WHERE "body_text" IS NOT NULL;
  IF unsealed > 0 THEN
    RAISE EXCEPTION 'messages.body_text still holds % unsealed rows; run the primary-device migration first', unsealed;
  END IF;
END
$$;--> statement-breakpoint
DROP INDEX "app"."messages_unsealed_body_idx";--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_body_available_or_deleted";--> statement-breakpoint
ALTER TABLE "app"."messages" DROP COLUMN "body_text";--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_body_available_or_deleted" CHECK ("app"."messages"."deleted_at" is not null or "app"."messages"."body_content_ref_id" is not null or "app"."messages"."body_sealed" is not null or "app"."messages"."body_status" is not null);--> statement-breakpoint
DROP TABLE "app"."workspace_content_migrations";

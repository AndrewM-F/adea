-- Plaintext chat bodies are deleted, not migrated (Andrew, 2026-11-01: "there is no important data to
-- migrate anyways"). A message whose body is still text and has no sealed body, content ref or status
-- becomes a deleted message, so the body is gone and the row (with the replies, receipts and turns
-- that point at it) stays. Then the plaintext column goes. The lock keeps a writer from adding a
-- plaintext row between the two statements.
LOCK TABLE "app"."messages" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
UPDATE "app"."messages" SET "deleted_at" = now(), "version" = "version" + 1, "updated_at" = now() WHERE "deleted_at" IS NULL AND "body_text" IS NOT NULL AND "body_sealed" IS NULL AND "body_content_ref_id" IS NULL AND "body_status" IS NULL;--> statement-breakpoint
DROP INDEX "app"."messages_unsealed_body_idx";--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_body_available_or_deleted";--> statement-breakpoint
ALTER TABLE "app"."messages" DROP COLUMN "body_text";--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_body_available_or_deleted" CHECK ("app"."messages"."deleted_at" is not null or "app"."messages"."body_content_ref_id" is not null or "app"."messages"."body_sealed" is not null or "app"."messages"."body_status" is not null);--> statement-breakpoint
DROP TABLE "app"."workspace_content_migrations";

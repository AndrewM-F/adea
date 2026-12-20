ALTER TABLE "app"."runtime_nodes" ADD COLUMN "host_id" text;--> statement-breakpoint
ALTER TABLE "app"."runtime_nodes" ADD COLUMN "forgotten_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "runtime_nodes_host_idx" ON "app"."runtime_nodes" USING btree ("workspace_id","host_id");--> statement-breakpoint
ALTER TABLE "app"."runtime_nodes" ADD CONSTRAINT "runtime_nodes_host_id_valid" CHECK ("app"."runtime_nodes"."host_id" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "app"."runtime_nodes" ADD CONSTRAINT "runtime_nodes_forgotten_revoked" CHECK ("app"."runtime_nodes"."forgotten_at" is null or "app"."runtime_nodes"."pairing_state" = 'revoked');
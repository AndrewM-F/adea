ALTER TYPE "app"."agent_lifecycle_state" ADD VALUE 'draft';--> statement-breakpoint
ALTER TABLE "app"."agents" ADD COLUMN "creation_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_workspace_creation_key_unique" ON "app"."agents" USING btree ("workspace_id","creation_key") WHERE "app"."agents"."creation_key" is not null;--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_creation_key_bounded" CHECK ("app"."agents"."creation_key" is null or length("app"."agents"."creation_key") between 1 and 128);
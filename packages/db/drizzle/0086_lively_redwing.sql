-- Workspace search matches every name and title with ilike('%query%'). A leading wildcard
-- cannot use a btree, so without trigrams each of those five reads scans the table. These
-- indexes are the access path for a substring match; partial ones carry the state the search
-- itself filters on, so they hold only rows the search can return.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX "agents_name_trgm_idx" ON "app"."agents" USING gin ("name" gin_trgm_ops) WHERE "app"."agents"."lifecycle_state" = 'active';--> statement-breakpoint
CREATE INDEX "agents_role_summary_trgm_idx" ON "app"."agents" USING gin ("role_summary" gin_trgm_ops) WHERE "app"."agents"."lifecycle_state" = 'active';--> statement-breakpoint
CREATE INDEX "artifacts_filename_trgm_idx" ON "app"."artifacts" USING gin ("filename" gin_trgm_ops) WHERE "app"."artifacts"."deletion_state" = 'active';--> statement-breakpoint
CREATE INDEX "artifacts_media_type_trgm_idx" ON "app"."artifacts" USING gin ("media_type" gin_trgm_ops) WHERE "app"."artifacts"."deletion_state" = 'active';--> statement-breakpoint
CREATE INDEX "channels_title_trgm_idx" ON "app"."channels" USING gin ("title" gin_trgm_ops) WHERE "app"."channels"."lifecycle_state" = 'active';--> statement-breakpoint
CREATE INDEX "projects_name_trgm_idx" ON "app"."projects" USING gin ("name" gin_trgm_ops) WHERE "app"."projects"."lifecycle_state" = 'active';--> statement-breakpoint
CREATE INDEX "projects_icon_key_trgm_idx" ON "app"."projects" USING gin ("icon_key" gin_trgm_ops) WHERE "app"."projects"."lifecycle_state" = 'active';--> statement-breakpoint
CREATE INDEX "tasks_title_trgm_idx" ON "app"."tasks" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "tasks_objective_trgm_idx" ON "app"."tasks" USING gin ("objective" gin_trgm_ops);
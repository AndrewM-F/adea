CREATE TABLE "app"."workspace_content_migrations" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"migrated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."workspace_content_migrations" ADD CONSTRAINT "workspace_content_migrations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messages_unsealed_body_idx" ON "app"."messages" USING btree ("workspace_id","sequence") WHERE "app"."messages"."body_text" is not null and "app"."messages"."body_sealed" is null;
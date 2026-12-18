CREATE TYPE "app"."conversation_guest_share_event_kind" AS ENUM('created', 'opened', 'revoked', 'closed', 'disabled', 'enabled');--> statement-breakpoint
CREATE TABLE "app"."conversation_guest_share_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"share_id" uuid,
	"owner_user_id" uuid,
	"actor_user_id" uuid,
	"kind" "app"."conversation_guest_share_event_kind" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."workspace_guest_share_policies" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"guest_shares_enabled" boolean DEFAULT true NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_share_events" ADD CONSTRAINT "conversation_guest_share_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_share_events" ADD CONSTRAINT "conversation_guest_share_events_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_share_events" ADD CONSTRAINT "conversation_guest_share_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."workspace_guest_share_policies" ADD CONSTRAINT "workspace_guest_share_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."workspace_guest_share_policies" ADD CONSTRAINT "workspace_guest_share_policies_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_guest_share_events_workspace_idx" ON "app"."conversation_guest_share_events" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "conversation_guest_share_events_created_idx" ON "app"."conversation_guest_share_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "conversation_guest_shares_owner_idx" ON "app"."conversation_guest_shares" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "conversation_guest_shares_sealed_expiry_idx" ON "app"."conversation_guest_shares" USING btree ("expires_at") WHERE "app"."conversation_guest_shares"."sealed" is not null;--> statement-breakpoint
CREATE INDEX "conversation_guest_shares_ended_idx" ON "app"."conversation_guest_shares" USING btree (coalesce("revoked_at", "expires_at"));
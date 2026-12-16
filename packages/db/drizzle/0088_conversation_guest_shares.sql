CREATE TYPE "app"."conversation_guest_feedback_state" AS ENUM('pending', 'used', 'dismissed');--> statement-breakpoint
CREATE TABLE "app"."conversation_guest_feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"share_id" uuid NOT NULL,
	"sealed" text NOT NULL,
	"state" "app"."conversation_guest_feedback_state" DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_guest_feedback_sealed_bound" CHECK (char_length("app"."conversation_guest_feedback"."sealed") between 1 and 12000 and "app"."conversation_guest_feedback"."sealed" ~ '^[A-Za-z0-9_-]+$')
);
--> statement-breakpoint
CREATE TABLE "app"."conversation_guest_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"guest_binding_digest" text,
	"sealed" text,
	"allow_feedback" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"first_opened_at" timestamp with time zone,
	"last_opened_at" timestamp with time zone,
	"open_count" integer DEFAULT 0 NOT NULL,
	"refused_opens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_guest_shares_token_unique" UNIQUE("token_digest"),
	CONSTRAINT "conversation_guest_shares_token_digest" CHECK ("app"."conversation_guest_shares"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "conversation_guest_shares_binding_digest" CHECK ("app"."conversation_guest_shares"."guest_binding_digest" is null or "app"."conversation_guest_shares"."guest_binding_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "conversation_guest_shares_sealed_bound" CHECK ("app"."conversation_guest_shares"."sealed" is null or (char_length("app"."conversation_guest_shares"."sealed") between 1 and 400000 and "app"."conversation_guest_shares"."sealed" ~ '^[A-Za-z0-9_-]+$')),
	CONSTRAINT "conversation_guest_shares_revoked_cleared" CHECK ("app"."conversation_guest_shares"."revoked_at" is null or "app"."conversation_guest_shares"."sealed" is null),
	CONSTRAINT "conversation_guest_shares_counts" CHECK ("app"."conversation_guest_shares"."open_count" >= 0 and "app"."conversation_guest_shares"."refused_opens" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_feedback" ADD CONSTRAINT "conversation_guest_feedback_share_id_conversation_guest_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "app"."conversation_guest_shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_shares" ADD CONSTRAINT "conversation_guest_shares_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_shares" ADD CONSTRAINT "conversation_guest_shares_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "app"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."conversation_guest_shares" ADD CONSTRAINT "conversation_guest_shares_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_guest_feedback_share_idx" ON "app"."conversation_guest_feedback" USING btree ("share_id","state");--> statement-breakpoint
CREATE INDEX "conversation_guest_shares_channel_idx" ON "app"."conversation_guest_shares" USING btree ("workspace_id","channel_id");
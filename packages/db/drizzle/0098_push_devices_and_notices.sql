CREATE TABLE "app"."push_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" text,
	"platform" text NOT NULL,
	"address" text NOT NULL,
	"channel" text,
	"preferences" jsonb NOT NULL,
	"time_zone" text DEFAULT '' NOT NULL,
	"held" integer DEFAULT 0 NOT NULL,
	"window_started_at" timestamp with time zone,
	"window_sends" integer DEFAULT 0 NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_devices_address_unique" UNIQUE("address"),
	CONSTRAINT "push_devices_platform_known" CHECK ("app"."push_devices"."platform" in ('web', 'ios', 'android')),
	CONSTRAINT "push_devices_address_bounded" CHECK (length("app"."push_devices"."address") between 1 and 2048),
	CONSTRAINT "push_devices_channel_ios" CHECK (("app"."push_devices"."platform" = 'ios') = ("app"."push_devices"."channel" is not null)),
	CONSTRAINT "push_devices_counts_nonnegative" CHECK ("app"."push_devices"."held" >= 0 and "app"."push_devices"."window_sends" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."push_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"event_key" text NOT NULL,
	"workspace_id" uuid,
	"channel_id" text,
	"task_id" text,
	"runtime_session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "push_notices_event_unique" UNIQUE("user_id","event_key"),
	CONSTRAINT "push_notices_event_key_bounded" CHECK (length("app"."push_notices"."event_key") between 1 and 200),
	CONSTRAINT "push_notices_links_bounded" CHECK (coalesce(length("app"."push_notices"."channel_id"), 0) <= 128 and coalesce(length("app"."push_notices"."task_id"), 0) <= 128 and coalesce(length("app"."push_notices"."runtime_session_id"), 0) <= 128)
);
--> statement-breakpoint
ALTER TABLE "app"."push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."push_notices" ADD CONSTRAINT "push_notices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."push_notices" ADD CONSTRAINT "push_notices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_devices_user_idx" ON "app"."push_devices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "push_devices_session_idx" ON "app"."push_devices" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "push_devices_seen_idx" ON "app"."push_devices" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "push_devices_held_idx" ON "app"."push_devices" USING btree ("id") WHERE "app"."push_devices"."held" > 0;--> statement-breakpoint
CREATE INDEX "push_notices_user_idx" ON "app"."push_notices" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "push_notices_workspace_idx" ON "app"."push_notices" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "push_notices_expiry_idx" ON "app"."push_notices" USING btree ("expires_at");
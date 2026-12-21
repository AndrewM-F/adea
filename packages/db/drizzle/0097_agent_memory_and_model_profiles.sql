CREATE TABLE "app"."agent_memory" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"status" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"text_sealed" jsonb,
	"source_kind" text NOT NULL,
	"source_channel_id" uuid,
	"proposal_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_memory_status_known" CHECK ("app"."agent_memory"."status" in ('pending', 'active', 'rejected', 'forgotten')),
	CONSTRAINT "agent_memory_text_matches_status" CHECK (("app"."agent_memory"."status" in ('pending', 'active')) = ("app"."agent_memory"."text_sealed" is not null)),
	CONSTRAINT "agent_memory_source_kind_known" CHECK ("app"."agent_memory"."source_kind" in ('user', 'conversation')),
	CONSTRAINT "agent_memory_revision_positive" CHECK ("app"."agent_memory"."revision" >= 1),
	CONSTRAINT "agent_memory_proposal_key_bounded" CHECK ("app"."agent_memory"."proposal_key" is null or length("app"."agent_memory"."proposal_key") between 1 and 300)
);
--> statement-breakpoint
CREATE TABLE "app"."agent_model_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"connection_ref" text NOT NULL,
	"provider_model" text NOT NULL,
	"thinking_level" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_model_profiles_name_bounded" CHECK (length(btrim("app"."agent_model_profiles"."name")) between 1 and 40),
	CONSTRAINT "agent_model_profiles_model_bounded" CHECK (length("app"."agent_model_profiles"."connection_ref") between 1 and 200 and length("app"."agent_model_profiles"."provider_model") between 1 and 200),
	CONSTRAINT "agent_model_profiles_thinking_level_known" CHECK ("app"."agent_model_profiles"."thinking_level" is null or "app"."agent_model_profiles"."thinking_level" in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
	CONSTRAINT "agent_model_profiles_revision_positive" CHECK ("app"."agent_model_profiles"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."agents" ADD COLUMN "model_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."agent_memory" ADD CONSTRAINT "agent_memory_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_memory" ADD CONSTRAINT "agent_memory_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "app"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_memory" ADD CONSTRAINT "agent_memory_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_memory" ADD CONSTRAINT "agent_memory_source_channel_id_channels_id_fk" FOREIGN KEY ("source_channel_id") REFERENCES "app"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_model_profiles" ADD CONSTRAINT "agent_model_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_model_profiles" ADD CONSTRAINT "agent_model_profiles_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_memory_owner_key_unique" ON "app"."agent_memory" USING btree ("agent_id","owner_user_id","proposal_key") WHERE "app"."agent_memory"."proposal_key" is not null;--> statement-breakpoint
CREATE INDEX "agent_memory_owner_idx" ON "app"."agent_memory" USING btree ("workspace_id","agent_id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_model_profiles_workspace_name_unique" ON "app"."agent_model_profiles" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_model_profile_id_agent_model_profiles_id_fk" FOREIGN KEY ("model_profile_id") REFERENCES "app"."agent_model_profiles"("id") ON DELETE set null ON UPDATE no action;
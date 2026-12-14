CREATE TYPE "app"."external_agent_oauth_grant_kind" AS ENUM('code', 'access', 'refresh');--> statement-breakpoint
CREATE TABLE "app"."external_agent_oauth_clients" (
	"client_id" text PRIMARY KEY NOT NULL,
	"client_name" text NOT NULL,
	"redirect_uris" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_oauth_clients_id" CHECK ("app"."external_agent_oauth_clients"."client_id" ~ '^xcl_[a-f0-9]{40}$'),
	CONSTRAINT "external_agent_oauth_clients_name" CHECK (char_length("app"."external_agent_oauth_clients"."client_name") between 1 and 120)
);
--> statement-breakpoint
CREATE TABLE "app"."external_agent_oauth_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"kind" "app"."external_agent_oauth_grant_kind" NOT NULL,
	"token_digest" text NOT NULL,
	"redirect_uri" text,
	"code_challenge" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_oauth_grants_token_unique" UNIQUE("token_digest"),
	CONSTRAINT "external_agent_oauth_grants_digest" CHECK ("app"."external_agent_oauth_grants"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "external_agent_oauth_grants_code_fields" CHECK (("app"."external_agent_oauth_grants"."kind" = 'code') = ("app"."external_agent_oauth_grants"."redirect_uri" is not null and "app"."external_agent_oauth_grants"."code_challenge" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."external_agent_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" uuid NOT NULL,
	"event_name" text NOT NULL,
	"callback_digest" text NOT NULL,
	"sealed" jsonb NOT NULL,
	"refresh_before" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_subscriptions_id" CHECK ("app"."external_agent_subscriptions"."id" ~ '^sub_[a-f0-9]{40}$'),
	CONSTRAINT "external_agent_subscriptions_callback_digest" CHECK ("app"."external_agent_subscriptions"."callback_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "app"."external_agent_oauth_grants" ADD CONSTRAINT "external_agent_oauth_grants_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_oauth_grants" ADD CONSTRAINT "external_agent_oauth_grants_client_id_external_agent_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "app"."external_agent_oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_subscriptions" ADD CONSTRAINT "external_agent_subscriptions_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_agent_oauth_grants_connection_idx" ON "app"."external_agent_oauth_grants" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "external_agent_subscriptions_connection_idx" ON "app"."external_agent_subscriptions" USING btree ("connection_id");
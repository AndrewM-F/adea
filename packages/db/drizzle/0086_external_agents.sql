CREATE TYPE "app"."external_agent_connection_state" AS ENUM('pending', 'ready', 'revoked');--> statement-breakpoint
CREATE TYPE "app"."external_agent_delivery_purpose" AS ENUM('message', 'ping');--> statement-breakpoint
CREATE TYPE "app"."external_agent_delivery_state" AS ENUM('queued', 'sent', 'failed', 'answered', 'cancelled');--> statement-breakpoint
CREATE TYPE "app"."external_agent_provider" AS ENUM('grok_bot', 'openai_dot');--> statement-breakpoint
CREATE TABLE "app"."external_agent_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "app"."external_agent_provider" NOT NULL,
	"state" "app"."external_agent_connection_state" DEFAULT 'pending' NOT NULL,
	"token_digest" text NOT NULL,
	"recipient_key" text NOT NULL,
	"label" text NOT NULL,
	"ready_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_connections_token_unique" UNIQUE("token_digest"),
	CONSTRAINT "external_agent_connections_token_digest" CHECK ("app"."external_agent_connections"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "external_agent_connections_recipient_key" CHECK ("app"."external_agent_connections"."recipient_key" ~ '^[A-Za-z0-9_-]{43}$'),
	CONSTRAINT "external_agent_connections_label" CHECK (char_length("app"."external_agent_connections"."label") between 1 and 80),
	CONSTRAINT "external_agent_connections_revoked" CHECK (("app"."external_agent_connections"."state" = 'revoked') = ("app"."external_agent_connections"."revoked_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."external_agent_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"delivery_key" text NOT NULL,
	"purpose" "app"."external_agent_delivery_purpose" NOT NULL,
	"conversation_ref" text NOT NULL,
	"claim_digest" text NOT NULL,
	"state" "app"."external_agent_delivery_state" DEFAULT 'queued' NOT NULL,
	"failure_code" text,
	"answer_due_at" timestamp with time zone NOT NULL,
	"claim_expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_deliveries_key_unique" UNIQUE("connection_id","delivery_key"),
	CONSTRAINT "external_agent_deliveries_claim_unique" UNIQUE("claim_digest"),
	CONSTRAINT "external_agent_deliveries_key" CHECK ("app"."external_agent_deliveries"."delivery_key" ~ '^[A-Za-z0-9._:-]{1,128}$'),
	CONSTRAINT "external_agent_deliveries_conversation_ref" CHECK ("app"."external_agent_deliveries"."conversation_ref" ~ '^conv_[a-f0-9]{64}$'),
	CONSTRAINT "external_agent_deliveries_claim_digest" CHECK ("app"."external_agent_deliveries"."claim_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "external_agent_deliveries_failure" CHECK (("app"."external_agent_deliveries"."state" = 'failed') = ("app"."external_agent_deliveries"."failure_code" is not null)),
	CONSTRAINT "external_agent_deliveries_due_order" CHECK ("app"."external_agent_deliveries"."answer_due_at" <= "app"."external_agent_deliveries"."claim_expires_at")
);
--> statement-breakpoint
CREATE TABLE "app"."external_agent_replies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"reply_id" text NOT NULL,
	"sealed" jsonb NOT NULL,
	"late" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_replies_reply_unique" UNIQUE("connection_id","reply_id"),
	CONSTRAINT "external_agent_replies_reply_id" CHECK ("app"."external_agent_replies"."reply_id" ~ '^[A-Za-z0-9._:-]{1,128}$')
);
--> statement-breakpoint
ALTER TABLE "app"."external_agent_connections" ADD CONSTRAINT "external_agent_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_deliveries" ADD CONSTRAINT "external_agent_deliveries_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_replies" ADD CONSTRAINT "external_agent_replies_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_replies" ADD CONSTRAINT "external_agent_replies_delivery_id_external_agent_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "app"."external_agent_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_agent_connections_user_idx" ON "app"."external_agent_connections" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "external_agent_replies_connection_idx" ON "app"."external_agent_replies" USING btree ("connection_id","created_at");
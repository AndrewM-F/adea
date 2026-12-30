CREATE TABLE "app"."external_agent_shared_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_shared_files_token_unique" UNIQUE("token_digest"),
	CONSTRAINT "external_agent_shared_files_token_digest" CHECK ("app"."external_agent_shared_files"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "external_agent_shared_files_size" CHECK ("app"."external_agent_shared_files"."size_bytes" >= 0 and "app"."external_agent_shared_files"."size_bytes" <= 26214400)
);
--> statement-breakpoint
ALTER TABLE "app"."external_agent_shared_files" ADD CONSTRAINT "external_agent_shared_files_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_agent_shared_files_connection_idx" ON "app"."external_agent_shared_files" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "external_agent_shared_files_expiry_idx" ON "app"."external_agent_shared_files" USING btree ("expires_at");

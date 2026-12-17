CREATE TABLE "app"."external_agent_bindings" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"setup_done" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_bindings_connection_unique" UNIQUE("connection_id")
);
--> statement-breakpoint
ALTER TABLE "app"."external_agent_bindings" ADD CONSTRAINT "external_agent_bindings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "app"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_bindings" ADD CONSTRAINT "external_agent_bindings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "app"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_agent_bindings" ADD CONSTRAINT "external_agent_bindings_connection_id_external_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "app"."external_agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_agent_bindings_workspace_idx" ON "app"."external_agent_bindings" USING btree ("workspace_id");
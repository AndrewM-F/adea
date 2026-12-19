CREATE TYPE "app"."task_lead_job_state" AS ENUM('requested', 'dispatched', 'running', 'awaiting_input', 'completed', 'failed', 'cancelled', 'manual_intervention');--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD COLUMN "lead_intent_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD COLUMN "lead_delegation_id" text;--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD COLUMN "lead_role" text;--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD COLUMN "lead_job_state" "app"."task_lead_job_state";--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD CONSTRAINT "tasks_lead_delegation_unique" UNIQUE("workspace_id","lead_delegation_id");--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD CONSTRAINT "tasks_lead_job_complete" CHECK (("app"."tasks"."lead_intent_id" is null and "app"."tasks"."lead_delegation_id" is null and "app"."tasks"."lead_role" is null and "app"."tasks"."lead_job_state" is null) or ("app"."tasks"."lead_intent_id" is not null and "app"."tasks"."lead_delegation_id" is not null and "app"."tasks"."lead_role" is not null and "app"."tasks"."lead_job_state" is not null));--> statement-breakpoint
ALTER TABLE "app"."tasks" ADD CONSTRAINT "tasks_lead_delegation_valid" CHECK ("app"."tasks"."lead_delegation_id" is null or "app"."tasks"."lead_delegation_id" ~ '^dlg_[0-9A-HJKMNP-TV-Z]{26}$');
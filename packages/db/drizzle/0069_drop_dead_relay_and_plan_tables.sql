DROP TABLE "app"."task_submissions";--> statement-breakpoint
DROP TABLE "app"."command_outbox";--> statement-breakpoint
DROP TABLE "app"."runtime_node_delivery_requests";--> statement-breakpoint
DROP TABLE "app"."coordination_plan_citations";--> statement-breakpoint
DROP TABLE "app"."coordination_plan_revisions";--> statement-breakpoint
DROP TABLE "app"."coordination_plans";--> statement-breakpoint
DROP TYPE "app"."task_submission_state";--> statement-breakpoint
DROP TYPE "app"."outbox_status";--> statement-breakpoint
-- Trigger functions created by 0056_coordination_plans for the tables dropped above.
DROP FUNCTION "app"."coordination_plan_history_immutable"();--> statement-breakpoint
DROP FUNCTION "app"."coordination_plans_identity_immutable"();--> statement-breakpoint
DROP FUNCTION "app"."coordination_plan_citation_sealed"();--> statement-breakpoint
DROP FUNCTION "app"."coordination_plan_revision_complete"();

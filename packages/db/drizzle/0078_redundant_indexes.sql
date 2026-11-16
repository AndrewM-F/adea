DROP INDEX "app"."auth_identities_resolution_idx";--> statement-breakpoint
DROP INDEX "app"."channel_read_states_workspace_user_idx";--> statement-breakpoint
DROP INDEX "app"."desktop_sessions_active_idx";--> statement-breakpoint
DROP INDEX "app"."legacy_audience_quarantine_channel_idx";--> statement-breakpoint
DROP INDEX "app"."runtime_node_keys_node_idx";--> statement-breakpoint
DROP INDEX "app"."workspace_events_replay_idx";--> statement-breakpoint
DROP INDEX "app"."workspace_memberships_user_idx";--> statement-breakpoint
CREATE INDEX "group_admissions_user_idx" ON "app"."group_admissions" USING btree ("user_id","workspace_id") WHERE "app"."group_admissions"."principal_kind" = 'user';
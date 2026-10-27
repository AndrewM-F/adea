ALTER TABLE "app"."sim_launch_codes" ADD COLUMN "membership_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."sim_sessions" ADD COLUMN "membership_id" uuid;
--> statement-breakpoint
CREATE FUNCTION "app"."invalidate_sim_membership"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.id IS DISTINCT FROM NEW.id OR OLD.role IS DISTINCT FROM NEW.role OR OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
    PERFORM pg_advisory_xact_lock(hashtext('adea.sim-authority'), hashtext(lower(OLD.workspace_id::text)));
    UPDATE app.sim_launch_codes SET consumed_at = now() WHERE membership_id = OLD.id AND consumed_at IS NULL;
    UPDATE app.sim_sessions SET revoked_at = now() WHERE membership_id = OLD.id AND revoked_at IS NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "sim_membership_authority_end" BEFORE DELETE OR UPDATE OF id, role, user_id, workspace_id ON "app"."workspace_memberships" FOR EACH ROW EXECUTE FUNCTION "app"."invalidate_sim_membership"();
--> statement-breakpoint
CREATE FUNCTION "app"."invalidate_sim_grant"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id OR OLD.surface IS DISTINCT FROM NEW.surface THEN
    PERFORM pg_advisory_xact_lock(hashtext('adea.sim-authority'), hashtext(lower(OLD.workspace_id::text)));
    UPDATE app.sim_launch_codes SET consumed_at = now() WHERE lower(workspace_id) = lower(OLD.workspace_id::text) AND surface = OLD.surface AND consumed_at IS NULL;
    UPDATE app.sim_sessions SET revoked_at = now() WHERE lower(workspace_id) = lower(OLD.workspace_id::text) AND surface = OLD.surface AND revoked_at IS NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "sim_grant_authority_end" BEFORE DELETE OR UPDATE OF workspace_id, surface ON "app"."sim_workspace_allowlist" FOR EACH ROW EXECUTE FUNCTION "app"."invalidate_sim_grant"();
--> statement-breakpoint
CREATE FUNCTION "app"."invalidate_sim_disabled_user"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE member_workspace uuid;
BEGIN
  IF NEW.disabled_at IS NOT NULL AND OLD.disabled_at IS DISTINCT FROM NEW.disabled_at THEN
    FOR member_workspace IN SELECT DISTINCT workspace_id FROM app.workspace_memberships WHERE user_id = OLD.id ORDER BY workspace_id LOOP
      PERFORM pg_advisory_xact_lock(hashtext('adea.sim-authority'), hashtext(lower(member_workspace::text)));
      UPDATE app.sim_launch_codes SET consumed_at = now() WHERE membership_id IN (SELECT id FROM app.workspace_memberships WHERE user_id = OLD.id AND workspace_id = member_workspace) AND consumed_at IS NULL;
      UPDATE app.sim_sessions SET revoked_at = now() WHERE membership_id IN (SELECT id FROM app.workspace_memberships WHERE user_id = OLD.id AND workspace_id = member_workspace) AND revoked_at IS NULL;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "sim_user_authority_end" BEFORE UPDATE OF disabled_at ON "app"."users" FOR EACH ROW EXECUTE FUNCTION "app"."invalidate_sim_disabled_user"();

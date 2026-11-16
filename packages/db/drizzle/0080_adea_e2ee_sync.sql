-- The end-to-end synchronized content policy is named for Adea, not the retired "Agent HQ"
-- codename. Postgres stores an enum value by its position, not its label, so renaming the label
-- rewrites every stored content ref at once without touching a row. The guard makes the migration
-- idempotent: a database whose enum already says adea_e2ee_sync is left as it is. Readers keep
-- accepting the old spelling from desktops, older clients and portable exports
-- (normalizeContentSynchronizationPolicy in @adea-ai/types).
DO $rename$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = to_regtype('"app"."content_synchronization_policy"')
      AND enumlabel = 'agent_hq_e2ee_sync'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = to_regtype('"app"."content_synchronization_policy"')
      AND enumlabel = 'adea_e2ee_sync'
  ) THEN
    ALTER TYPE "app"."content_synchronization_policy" RENAME VALUE 'agent_hq_e2ee_sync' TO 'adea_e2ee_sync';
  END IF;
END
$rename$;

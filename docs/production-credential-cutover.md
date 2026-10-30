# Adea production credential rotation

Cutover procedure. Source configuration alone does not prove the live rotation is complete; record deployment and acceptance evidence when executed.

## Verified scope

The production `octy-web` Worker uses seven bindings from the Cloudflare Secrets Store named `control-plane-neon`. Both database Hyperdrives already connect to Railway PostgreSQL. The remaining Neon name is a store label, not an active Neon database connection. Cloudflare offers no supported store rename in the inspected API/dashboard.

The user confirms there are no users. A short maintenance window and session invalidation are acceptable. Preserve database contents and role grants. Do not add dual-secret compatibility or historical fallback code.

## Target configuration

Replace this Worker's Secrets Store bindings with five script-scoped secrets:

- DATABASE_URL: new password for existing `adea_prod_app` role and existing Railway database.
- AUTH_DATABASE_URL: new password for existing `adea_prod_auth_app` role and existing Railway database.
- AUTH_SECRET: fresh cryptographically random session secret.
- CONTROL_PLANE_SIGNING_KEY: fresh Ed25519 private key; matching public key and a new key ID in Control Plane's trusted-key configuration.
- AUTH_RESEND_API_KEY: new sending-only API key scoped to the verified `adea.dev` domain.

Represent AUTH_BASE_URL and AUTH_TRUSTED_ORIGINS as explicit public configuration rather than secret records. Canonical application origin is https://octy.ink. Preserve the explicitly owner-approved browser trust list https://octy.ink,https://adea.dev. Desktop origin policy is outside this change.

Update both `apps/web/cloudflare.config.ts` and `apps/web/wrangler.jsonc` so future deployments preserve the declared bindings. A dashboard-only change is insufficient because deployment replaces the binding set.

## Execution prerequisites

- Obtain specific approval for credential creation, deployment/configuration, revocation and eventual store deletion.
- Establish an authorized secure execution path with database-owner access. Current connected Railway metadata tools do not establish SQL execution access.
- Recheck current Worker bindings, Hyperdrive origins, Railway deployment state and staged changes immediately before writing. Do not accept unrelated staged changes.
- Check the complete Secrets Store inventory and all consumers before retiring it. The seven known Worker bindings are not proof that the entire store contains only those seven records.
- Use a secure executor for generated values and direct transfer to the intended services. No secret values in chat, Git, shell arguments/history, logs, or saved deliverables.

## Cutover order

1. Prepare and test source declarations and binding parity without merging/deploying an unprovisioned configuration.
2. Generate the two role passwords, session secret and signing key securely. Create the domain-scoped Resend key. Record only identifiers in the execution report.
3. During the maintenance window, rotate the existing Railway runtime roles in place. Update their corresponding Cloudflare Hyperdrive credentials and the Worker URL secrets. Do not change database/schema ownership or grants.
4. Replace the identified application signer in `CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS` with the new public key and key ID. Preserve unrelated signers, issuer and route scope checks. Deploy the coordinated Control Plane and Worker configuration.
5. Verify both database roles, app startup, fresh authentication, session persistence, authenticated scoped Control Plane requests, rejection of the retired signing key, and a test email to the user's authorized test account.
6. Revoke the identified old `octy-web-auth` Resend key after the replacement works. Confirm no application configuration still references the old store.
7. Delete the obsolete store only after a full inventory/consumer check establishes that no unrelated or unrecoverable records would be lost, and specific deletion approval covers that inventory. Otherwise retain it and report the exact remaining records/consumers.

## Acceptance evidence

- Source and deployed binding lists agree; no production binding references the retired store.
- Both Hyperdrives and database URLs target the existing Railway database with the intended least-privileged roles.
- Fresh auth and one signed Control Plane request succeed; old signer is rejected.
- Resend accepts and delivers the test message; the retired key is revoked.
- No secret values appear in logs, repository changes or the final report.
- Report exact deployments, test results, retired credential IDs, and any remaining cleanup. Do not claim completion from a deployment-success status alone.

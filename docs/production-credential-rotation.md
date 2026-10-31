# Adea production credential rotation

## Current configuration

The production `octy-web` Worker uses script-scoped secrets. Both database
Hyperdrives connect to Railway PostgreSQL. Source declarations in
`apps/web/cloudflare.config.ts` and `apps/web/wrangler.jsonc` must agree with the
deployed bindings; verify live state before each rotation rather than treating
this document as a deployment receipt.

The application credential set is:

- `DATABASE_URL`: the existing Railway database's `adea_prod_app` role.
- `AUTH_DATABASE_URL`: the existing Railway database's `adea_prod_auth_app` role.
- `AUTH_SECRET`: the session-signing secret.
- `CONTROL_PLANE_SIGNING_KEY`: the Ed25519 application signer. Its public key and
  key ID must match the Control Plane trusted-key configuration.
- `AUTH_RESEND_API_KEY`: a sending-only key scoped to the verified `adea.dev` domain.

`AUTH_BASE_URL` and `AUTH_TRUSTED_ORIGINS` are public configuration, not secrets.
The canonical application origin is https://octy.ink; the approved browser trust
list is https://octy.ink,https://adea.dev. Desktop origin policy is separate.

## Before rotation

- Obtain approval for the specific credential creation, configuration changes and
  revocations. Confirm an acceptable maintenance window and session invalidation.
- Recheck Worker bindings, Hyperdrive origins, Railway roles and deployment state.
  Preserve database contents, schema ownership, grants and unrelated signers.
- Use authorized database-owner access and a secure executor for credential
  generation and direct transfer. Keep secret values out of chat, Git, shell
  arguments/history, logs and saved deliverables.
- Inventory each credential's consumers. The account Secrets Store also holds
  unrelated R2, vault and Turnstile records; application rotation does not authorize
  deleting that store or its unrelated records.

## Rotation order

1. Prepare and test any necessary binding declaration changes. Do not deploy a
   configuration that refers to an unprovisioned credential.
2. Generate the two role passwords, session secret and signing key securely. Create
   the domain-scoped Resend key. Record only non-secret identifiers.
3. Rotate the existing Railway runtime roles in place, then update their
   corresponding Hyperdrive credentials and Worker URL secrets.
4. Replace the identified application's public signer and key ID in
   `CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS`. Preserve unrelated signers, issuer
   checks and route scopes. Deploy coordinated Control Plane and Worker changes.
5. Verify both database roles, app startup, fresh authentication, session
   persistence, authenticated scoped Control Plane requests, rejection of the
   retired signer, and delivery to the authorized test email account.
6. Revoke the superseded email credential once its replacement is verified.
   Retire only inventoried obsolete records under the approved scope.

Do not add dual-secret compatibility, historical fallback paths or secret copies
for recovery. Keep future deployments aligned with the declared binding set.

## Completion evidence

Record the exact deployments, credential identifiers, checks and retirement
results without secret values. Source/deployed binding parity, correct Railway
roles, fresh authentication, signed-request acceptance and retired-signer
rejection must be verified. Email acceptance alone is insufficient: verify
delivery as well. A successful deployment is not proof of authentication or
credential-rotation completion.

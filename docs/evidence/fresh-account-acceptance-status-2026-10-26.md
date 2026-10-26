# Fresh-account acceptance status — 2026-10-26

This is the #1564 acceptance and source-attribution record for the published
repository head `0454158191cc26be727fc475aad5d77213752fd8`. It records what the
available evidence establishes and the gates that remain open. It does not
authorize or report a production account operation, deployment, configuration
change, or data copy.

## Scope and ownership

- **Repository:** `adea-ai/adea`.
- **Scope owner:** the #1564 Railway acceptance and documentation lane.
- **Completed:** Railway migration, source qualification, and protected
  production readiness are recorded in [#1564](https://github.com/adea-ai/adea/issues/1564).
- **Separate owner:** auth implementation and deployed lifecycle acceptance
  remain in [#1561](https://github.com/adea-ai/adea/issues/1561). This record
  consumes that lane's existing evidence and does not change auth paths or
  repeat account operations.
- **Independent follow-up:** the post-cutover cost observation remains
  separate from migration completion, as described in the
  [Railway cost-week plan](../guides/railway-cost-week-plan.md).

## Evidence available

- The latest repository `main` head inspected for this record is
  `0454158191cc26be727fc475aad5d77213752fd8`.
- Current production source attribution is verified by the successful
  [Cloudflare Production run 40248661961, job
  121335551306](https://github.com/adea-ai/adea/actions/runs/40248661961/job/121335551306).
  The job checked out current `main` at
  `0454158191cc26be727fc475aad5d77213752fd8` and logged that it uploaded and
  deployed `octy-web` for the `octy.ink` custom domain. Its reported version
  matches the read-only dashboard's active, ready production version at 100%
  traffic. The workflow job title has a stale `adea-web` label; the
  [Cloudflare config](../../apps/web/cloudflare.config.ts) and deploy output
  identify the target as `octy-web`. The full version ID remains in the linked
  run and is not copied into this public record.
- Initial read-only checks found an anonymous session response of `null` and
  rendered sign-in and create-account screens; those checks established
  endpoint and UI reachability only.
- The user reports creating an account with a personal email address. A
  read-only mailbox view showed its verification message from the configured
  Adea sender, and a cache-disabled session read showed an active session with
  `emailVerified: true`. This establishes one personal-address verification
  and signed-in web session. The personal address, session identifiers, and
  cookies are not recorded here.
- The user reports not receiving a verification message at `test@adea.dev`.
  Searches of the observed recipient inboxes found no Octy message for the
  attempted custom addresses. This establishes only that no message was
  observed in those inboxes; no provider event, bounce, or suppression record
  identifies the failure stage.
- At this source head, the [Cloudflare config](../../apps/web/cloudflare.config.ts)
  binds `AUTH_EMAIL` with an allowed sender and no destination-domain allowlist;
  [auth-email.ts](../../apps/web/src/server/auth-email.ts) sends to
  `message.email`. This rules out a recipient-domain allowlist in these app
  paths, not provider-side restrictions or routing issues.
- [Cloudflare's published Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)
  say that before a sending domain is onboarded, messages can go only to
  verified destination addresses; after onboarding, any recipient can receive.
  The connected Email Sending view showed no configured sending-domain row or
  provider event trace. The documented pre-onboarding limit is therefore a
  plausible explanation for the observed difference, but it is not confirmed
  without a send/suppression event. A shared sender/recipient domain alone does
  not establish a mail loop; no plan upgrade or mail setting change was made.
- Merged PR [#1607](https://github.com/adea-ai/adea/pull/1607) supplies local,
  synthetic auth/session-lifecycle evidence. It does not establish deployed
  Railway signup, actual email delivery, or an installed desktop lifecycle.

## Remaining acceptance gates

- **Custom-address delivery and reset email:** delivery to the attempted custom
  addresses and successful password-reset delivery remain unproven. The
  current connected provider surface supplied no send/suppression trace. If
  forwarding is needed to test `test@adea.dev`, confirm where that forwarding
  is managed; no routing configuration was changed. The #1561 auth lane is
  investigating delivery. Verification remains enabled.
- **Deployed lifecycle:** web and desktop signup/login, PKCE, origin/CSRF
  refusals, refresh, logout/revocation, authoritative readback, and cleanup
  remain unproven beyond the one personal-address verification and active
  web session above. Installed desktop lifecycle remains unproven. Use verified
  evidence from the #1561 owner; do not infer these results from reachability
  or local fixtures.

Production account and infrastructure details remain in the private
operational record. No credential or detailed infrastructure receipt is
included here; the deployment version ID is available only through the linked
public run.

## Current state

**Status: one personal-address verification and active web session are
established; custom-address delivery and the remaining deployed lifecycle are
blocked on evidence.** The user-reported missing `test@adea.dev` message is
consistent with Cloudflare's pre-onboarding recipient limit, but the provider
failure stage is unverified. No account or configuration operation, resend,
plan upgrade, or deployment was performed by this documentation lane. Keep
#1564 open until the #1561 delivery and lifecycle evidence is complete.

Do not import legacy passwords or sessions, copy production data, add dual
writes, delete the retained Railway data, or weaken verification. Cost
observation stays a separate follow-up.

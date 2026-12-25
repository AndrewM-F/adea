# Spec: guest access threat model (adea#409)

- Status: approved by the Adea security engineers on 2026-12-18 for the shipped scope (read-only
  snapshot links and approval-gated guest suggestions). The project owner asked on 2026-12-16
  that the team run its own security reviews, so this page is the acceptance threat model that
  #409 requires.
- Scope: guest links as landed in !1686 and hardened in !1711 (two internal code reviews,
  December 2026), plus the CSP path fix that ships with this page. The behaviour contract is
  [Guest links of one conversation](./local-content.md#guest-links-of-one-conversation-adea409);
  this page says what can go wrong, which code stops it, and what is still open.
- Kill switch: every guest route answers 404 unless `ADEA_GUEST_SHARES=enabled`
  (`guestSharesEnabled` in `apps/web/src/server/guest-share-request.ts`). Production sets it in
  `apps/web/wrangler.jsonc` and `apps/web/cloudflare.config.ts`. Unsetting it turns the feature
  off without a deploy of code. A workspace's owners and admins can also turn links off for their
  workspace alone (`setGuestSharePolicy`, F5).

## Verdict

Guest links meet the #409 policy for the current scope. No open finding is rated high or medium.
One real gap (the guest page's CSP did not cover `/GUEST` or `/guest/`) is fixed in the same
merge request. The remaining gaps are low or informational and are listed under
[Follow-ups](#follow-ups). The feature stays enabled.

## Assets

1. **Conversation content** the owner picks: message text, author labels, times and the
   conversation title. Everywhere else in Adea this content is end-to-end sealed under the
   workspace content key (see [Encryption](./local-content.md#encryption)).
2. **The snapshot key**: a fresh 256-bit AES-GCM key per share, made in the owner's window.
3. **The capability token**: 256 bits, made by the relay per share, shown once.
4. **The guest binding secret**: 256 bits, made in the guest's browser on first open.
5. **Guest suggestions**: text a guest leaves for the owner, sealed with the snapshot key.
6. **Authority**: the owner's session, workspace membership, channel access, agents and turn
   authority. A guest must never gain any of it.
7. **Metadata**: which workspace, conversation and person a share belongs to, open counts and
   times, client addresses.

## Actors

- **Owner**: a signed-in, non-temporary member who can write the conversation.
- **Guest**: whoever holds the link and opened it first, in one browser. Unauthenticated.
- **Link holder who is not the guest**: someone the link was forwarded to, a mail scanner, a
  chat preview bot, a shoulder surfer.
- **Internet attacker**: no link; can call `/api/guest-shares/*` at will.
- **Other workspace members**: teammates, including ones later removed.
- **Relay operator or a compromised relay**: can read Postgres, Worker logs and request bodies.
- **Malicious guest**: holds a valid link and tries to reach more than the snapshot, or to steer
  the owner's agents through suggestions.

## Trust boundaries

1. **Owner desktop window.** The trust root. It opens the sealed conversation, builds the snapshot
   (`shareableMessages`, `guestSnapshot` in `packages/workspace-ui/src/guest-share-model.ts`),
   makes the key and seals (`createGuestShare`, same file; `sealGuestText` in
   `packages/api-client/src/guest-shares.ts`), and keeps the key in its own storage
   (`guestShareKeys`). Plaintext never leaves this boundary except into the link the owner copies.
2. **octy.ink web and Worker.** Serves `/guest` and the guest and owner API routes
   (`apps/web/src/server/effect/guest-shares.ts`, `apps/web/src/server/guest-share-request.ts`).
   Sees ciphertext, digests, metadata and the token at the moment it makes it. Never sees the key.
3. **Postgres** (`conversation_guest_shares`, `conversation_guest_feedback`, migration 0088;
   `workspace_guest_share_policies`, `conversation_guest_share_events`, migration 0090). Holds
   ciphertext, the token digest, the binding digest, audit counters, the workspace switch and the
   audit trail (ids, people and times only).
4. **Durable Objects.** Not on any guest path. The guest routes and the owner's share routes do
   not touch `PiDeviceRelay`, `PasswordHasher`, `RequestRunner` (`runnerServes` excludes them) or
   any other object, and nothing about a share is pushed through them. Revocation reaches the
   guest by polling, not by a relay socket.
5. **Relay end-to-end boundary.** The workspace content key never leaves members' devices. A
   guest link does not hand out that key or any wrap of it; it carries its own one-off key, so the
   exception is exactly the messages the owner picked.
6. **Guest browser.** Untrusted. It holds the link fragment (share id, token, key) and its binding
   secret, and renders the snapshot.

## What the server can read (E2E boundary)

| Data                                   | Worker / Postgres can read                  |
| -------------------------------------- | ------------------------------------------- |
| Snapshot text, title, author labels    | No: AES-GCM ciphertext only                 |
| Snapshot key                           | No: fragment only, never sent               |
| Suggestion text                        | No: ciphertext under the same key           |
| Capability token                       | Only while making it; stored as SHA-256     |
| Guest binding secret                   | No: stored and compared as SHA-256          |
| Workspace, conversation, owner ids     | Yes                                         |
| Expiry, revoke time, open counts/times | Yes                                         |
| Ciphertext length, suggestion count    | Yes (reveals rough snapshot size)           |
| Guest IP address                       | Transiently at the edge; not stored by Adea |
| Audit trail: which link, who, when     | Yes (ids, people and kind; 90 days)         |

Evidence: the create body is exactly `{ sealed, lifetime, allowFeedback }`
(`guestShareCreateResponse`, `onlyKeys`) and the dialog test "seals the chosen messages, shows
the link once, and keeps the key here" in
`packages/workspace-ui/tests/unit/guest-share-dialog.test.tsx` asserts that no message text
appears in the request body and that the key lands only in the window's storage. The guest's
open sends `{ shareId, token, binding, recheck? }` only (`openGuestShare` in
`apps/web/src/lib/guest-share-open.ts`; test "opens the snapshot with the key and never sends the
key" in `apps/web/test/guest-share-open.test.ts`).

## Threats and mitigations

Each row names the code that stops the threat, verified by reading it on main `33c8efc58`, or
marks a GAP. S, T, R, I, D and E are the STRIDE classes.

### 1. Token generation, entropy and storage

| Threat                                  | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guessable token, key or binding         | S      | `newGuestShareSecret` (`packages/api-client/src/guest-shares.ts`): 32 bytes from `crypto.getRandomValues`, base64url. Server side it is called in `guestShareHandlers.create` (`apps/web/src/server/effect/guest-shares.ts`). A create that names a request key (`Idempotency-Key`, 32 random bytes from the owner's window) takes its token from HMAC-SHA-256, keyed with `AUTH_SECRET`, over that key, the owner, the conversation and the sealed snapshot (`repeatableToken`), so the key alone gives nobody the link, so the same request sent again after a lost answer gets the same link; a shorter key is refused with 400. |
| Database leak reveals working tokens    | I, S   | Only `guestSha256Hex(token)` is stored (`guestShareCreateResponse`); column `token_digest` is unique and checked `^[0-9a-f]{64}$` (migration 0088). The binding is stored the same way (`guest_binding_digest`). Test: "the stored digest is the token's SHA-256, never the token" in `apps/web/test/guest-share-request.test.ts`.                                                                                                                                                                                                                                                                                                  |
| Token in URLs, logs, Referer, history   | I      | The token and key ride in the fragment (`guestLinkUrl`), which browsers never send. `takeGuestLink` (`apps/web/src/lib/guest-share-open.ts`) clears it with `history.replaceState`. Guest calls send the token in a POST body with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`. Worker observability has `invocation_logs: false` and `redact_query_string: true` (`apps/web/wrangler.jsonc`).                                                                                                                                                                                                                        |
| Unsalted SHA-256 is fast to brute force | S      | Not exploitable: the input is 256 random bits, not a password.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Ciphertext swapped between purposes     | T      | `sealGuestText` binds `adea-guest-snapshot-v1` or `adea-guest-feedback-v1` as AES-GCM associated data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 2. Expiry

| Threat                             | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Owner picks an unbounded lifetime  | E      | `GUEST_SHARE_LIFETIMES` allows `1h`, `24h`, `7d` only; `guestShareCreateResponse` refuses anything else and computes `expiresAt` on the server.                                                                                                                                                              |
| Expired link still opens           | S, I   | `openGuestShare` (`packages/db/src/guest-shares.ts`) refuses when `expiresAt <= now` and clears that share's ciphertext; the binding update requires `live(now)`; `submitGuestFeedback` requires `live(now)`. Test: "stop at expiry and on revoke" (web) and "expiry drops the ciphertext" (DB integration). |
| Expired ciphertext lingers at rest | I      | `sweepGuestShares` drops expired ciphertext, ended suggestions and rows 30 days after they ended. The Worker's hourly cron runs it until a pass comes back short (`runGuestShareSweep`, `apps/web/src/server/guest-share-sweep.ts`; F1, done).                                                               |

### 3. Revocation

| Threat                                      | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Revoked link keeps serving                  | I      | `revokeGuestShare` sets `revoked_at`, nulls `sealed` and deletes waiting suggestions in one transaction; the check constraint `conversation_guest_shares_revoked_cleared` forbids a revoked row with ciphertext.                                                                                                                                                                |
| Guest page keeps showing after revoke       | I      | `GuestSharePage` (`apps/web/src/components/guest-share-page.tsx`) re-checks every 60 s while visible and clears the view on 404. Residual: up to a minute, longer while the tab is hidden. What was already read or copied cannot be recalled; the owner's dialog says so.                                                                                                      |
| Someone else revokes or lists my links      | T, E   | `revokeGuestShare`, `listGuestShares`, `ownedReadableShare` filter on `owner_user_id` and `workspace_id`. Test: "only the owner, in the share's own workspace, lists, revokes and decides".                                                                                                                                                                                     |
| Owner loses access but links live on        | E      | `removeWorkspaceMembership`, `beginWorkspaceDeletion` and `archiveWorkspace` (`packages/db/src/workspaces.ts`) call `revokeWorkspaceGuestShares`; `deleteAccountForAuthIdentity` (`packages/db/src/account-deletion.ts`) calls `revokeOwnerGuestShares` (`packages/db/src/guest-share-revocation.ts`). A lost channel grant is caught on every guest call by `ownerStillReads`. |
| Cross-site request rides the owner's cookie | T      | `guestShareWriteRefusal` refuses cross-site `Sec-Fetch-Site`, a foreign `Origin` and non-JSON bodies on create, revoke and decide, before the session is read. Test: "another site's request is refused before the session is read".                                                                                                                                            |

### 4. Replay and stolen credentials

| Threat                                        | STRIDE | Mitigation                                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forwarded or scanned link opens elsewhere     | S, I   | The first open binds the share to `SHA-256(binding)` atomically (`openGuestShare`, `coalesce` update guarded by `guest_binding_digest is null or = digest`). Other browsers get the same 404 and are counted by `refuseOpen`; at `GUEST_SHARE_REFUSED_OPENS_MAX` (5) the share revokes itself. |
| Link scanner binds the share before the guest | D      | `GuestSharePage` shows "Open shared conversation" and only `guestBinding` (on click) makes a binding secret; `keptGuestBinding` reads without making one.                                                                                                                                      |
| Replay of an open or recheck                  | S      | Opens are idempotent reads by the bound browser; a `recheck` never binds and is not counted (`openGuestShare`). Replaying from another browser fails the binding check.                                                                                                                        |
| Stolen browser binding plus link              | S      | Accepted residual: an attacker holding both the fragment and the guest's `localStorage` binding is the guest. Mitigated by expiry, owner revoke and the open counter the owner sees.                                                                                                           |
| Recheck races a revoke                        | I      | Accepted: the recheck path reads then returns outside a transaction, so a revoke landing in the same milliseconds can let one last answer through to the already bound browser, which already holds that content.                                                                              |

### 5. Enumeration, brute force and rate limits

| Threat                                  | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Guess tokens or share ids               | S, I   | 256-bit token, random UUID ids, and one indistinguishable `guestMissing()` 404 for wrong id, wrong token, other browser, expired, revoked, owner without access and feature off. The lookup selects by id and digest together, so a known id with a wrong token takes the same path as an unknown id.                                                                                                  |
| Hammer the unauthenticated routes       | D      | `guestShareGuestProgram` draws from `takeGuestRequest` before any database read: 30 calls a minute per address (`GUEST_SHARE_LIMITER` in `wrangler.jsonc`), IPv6 by /64 (`guestAddressBucket`), falling back to an in-isolate `createSyncRateLimiter` when the binding is absent or fails. Bodies are capped (`readBody`).                                                                             |
| Owner or workspace used to host content | D, E   | `createGuestShare` caps live links (5 per conversation, 20 per person, 50 per workspace) and daily creates (30 per person, 100 per workspace) under advisory locks; temporary accounts are refused. Snapshot capped at 400,000 sealed characters, suggestions at 12,000 and 10 waiting per share (DB check constraints too).                                                                           |
| Sweep or count queries slow under load  | D      | Migration 0090 (F2, done): `conversation_guest_shares_owner_idx` serves the owner side of `shareCounts` (the workspace side rides `conversation_guest_shares_channel_idx`), the partial `conversation_guest_shares_sealed_expiry_idx` (`expires_at` where `sealed is not null`) serves the sweep's first pass and `conversation_guest_shares_ended_idx` (`coalesce(revoked_at, expires_at)`) its last. |

### 6. Scope narrowing

| Threat                                             | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Member who cannot write shares a conversation      | E      | `guestShareOwnerProgram` runs `authorizeConversationWriteEffect` (`apps/web/src/server/workspace-authorization.ts`) before create; `createGuestShare` re-checks `requireChannelAccess(..., 'write')` and live membership inside the transaction with the workspace and membership rows held `FOR SHARE`.                                      |
| Guest sees more than the chosen messages           | I      | The snapshot is built from the messages the owner ticks, with a preview (`GuestShareDialog`, `packages/workspace-ui/src/guest-share-dialog.tsx`). `guestSnapshot` keeps display labels, text and times only; teammates appear as "Teammate". `parseGuestSnapshot` rejects any extra key. No ids, files, keys or workspace metadata are in it. |
| Guest reaches other conversations or the workspace | E      | The guest has no session and the only guest routes are open and feedback for one share. The share row binds workspace and channel; nothing takes a channel id from the guest.                                                                                                                                                                 |
| Read-only share accepts input                      | E      | `submitGuestFeedback` requires `allow_feedback = true`, the bound browser and a live share; `allowFeedback` defaults off in the dialog and the schema.                                                                                                                                                                                        |

### 7. Approval-gated feedback

| Threat                                         | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Guest input reaches an agent without the owner | E      | Suggestions are stored sealed in `conversation_guest_feedback` with state `pending`. Nothing on the server reads them except `listGuestFeedback` for the owner. The only path out is the owner pressing "Use as draft" (`GuestShareRow`'s `decide` in `guest-share-dialog.tsx`), which calls `onUseSuggestion`, and `ConversationSurface` puts the text in the owner's unsent composer draft (`props.onDraftChange`). Sending is the owner's own turn under the conversation's normal permission mode. Test: "a suggestion becomes a draft only when the owner uses it". |
| Guest answers an approval or runs a tool       | E      | No guest route touches turns, approvals, tools, files, settings or providers. `decideGuestFeedback` only moves `pending` to `used` or `dismissed`.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Late suggestion after revoke or owner removal  | E      | `submitGuestFeedback` locks the share `FOR UPDATE`, requires it live and re-runs `ownerStillReads`; revoke deletes pending suggestions; `ownedReadableShare` re-checks before list and decide.                                                                                                                                                                                                                                                                                                                                                                           |
| Prompt injection through a suggestion          | T      | Mitigated by owner review: the text lands in the composer where the owner reads and edits it. Once used, the draft quotes the text under a guest label (`guestSuggestionDraft`), so the sent turn and transcript show a guest wrote it (F3, done).                                                                                                                                                                                                                                                                                                                       |

### 8. Archived or removed workspaces and owners

| Threat                                               | STRIDE | Mitigation                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archived or deletion-pending workspace keeps serving | I      | `requireLiveMembership` (used by `ownerStillReads` on every guest call) requires `deleted_at` and `deletion_requested_at` to be null; archive and deletion request revoke all the workspace's links. Reopening an archived workspace does not revive them (revoke is final). |
| Create races archive or removal                      | E      | `createGuestShare` holds the workspace row and `lockWorkspaceMembership` before inserting. Tests: "a create racing an archive waits for it and is refused", "a create racing a member's removal".                                                                            |
| Deleted account's links survive                      | I      | `revokeOwnerGuestShares` in the account deletion transaction; `owner_user_id` also cascades on user delete. Test: "deleting an account revokes every guest link it made".                                                                                                    |
| Channel or workspace deleted                         | I      | `channel_id` and `workspace_id` foreign keys cascade.                                                                                                                                                                                                                        |

### 9. CSP and XSS on /guest

| Threat                                  | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot text runs as script            | T, E   | `GuestSharePage` renders every field as Solid text nodes; no `innerHTML`. `parseGuestSnapshot` enforces types and lengths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Injected script exfiltrates the key     | I      | `guestDocumentPolicy` (`apps/web/src/start/http-policy.ts`, called from `apps/web/src/start/worker.ts`) sets `guestContentSecurityPolicy`: `default-src 'none'`, scripts only from self or the per-response nonce, `connect-src 'self'`, `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'none'`, plus `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `nosniff`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| CSP skipped on a path variant           | E      | **GAP, fixed in this MR.** The router matches routes without regard to case or trailing slashes, so `/GUEST` and `/guest/` rendered the guest page, but the policy compared the path to `/guest` exactly and sent no CSP. `isGuestDocumentPath` now normalizes the same way, and the zod `jitless` boot script in `__root.tsx` uses the same match. Test: "covers every path the router renders as the guest page" in `apps/web/test/guest-document-policy.test.ts`.                                                                                                                                                                                                                                                                                                                                     |
| Framing or clickjacking the open button | T      | `frame-ancestors 'none'` and `X-Frame-Options: DENY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Search engines index a link page        | I      | `noindex` and `no-referrer` meta on the route (`apps/web/src/start/routes/guest.tsx`); API answers are `private, no-store`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Same origin as the signed-in app        | I      | F4, code done: with `ADEA_GUEST_ORIGIN` set, links open on a host of their own that never gets the app's host-only cookies; there the Worker drops `Cookie`, sets none and answers 404 for every route but the guest page, its two routes, framework endpoints and files (`guestOriginRequest`, `apps/web/src/start/http-policy.ts`), so `connect-src 'self'` reaches no authenticated route. The owner's window takes the relay's origin only under the app's own domain (`guestLinkOriginFrom`). On either origin the page forgets the kept fragment and the share's binding once the link answers 404 (`forgetGuestLink`). **Deployment gate:** the production configuration declares the guest Custom Domain and variable; the live DNS record and Worker route still require operator verification. |

### 10. Logging, privacy and enterprise rules

| Threat                                       | STRIDE | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tokens, keys or content in logs              | I      | Guest code paths do not log. Token and key never appear in a URL. Invocation logs are off. An unexpected database error reaching the Worker's failure log could carry query parameters, which are digests and ciphertext only.                                                                                                                                                                                    |
| Guest IP retained                            | I      | `takeGuestRequest` keys the limiter on a truncated SHA-256 of the address bucket and Adea stores nothing. Note: a hash of an IPv4 address can be reversed by trying all addresses, so the key is pseudonymous, and Cloudflare holds it for the one-minute window only.                                                                                                                                            |
| Teammates' identities exposed to outsiders   | I      | `shareableMessages` labels every other person "Teammate"; only the owner's chosen display name and agent names appear.                                                                                                                                                                                                                                                                                            |
| Telemetry leaks                              | I      | Adea ships no telemetry (`docs/privacy.md`, enforced by `bun run check:privacy`). Guest shares write no workspace events.                                                                                                                                                                                                                                                                                         |
| Workspace cannot forbid sharing to outsiders | E      | F5, done: owners and admins turn links off for the workspace (`setGuestSharePolicy`), which revokes every live link under the workspace row's `FOR UPDATE` lock and refuses creates, lists and guest calls until it is on again; they read the audit trail of links made, opened, revoked and closed (`readGuestSharePolicy`) in Settings › Workspace › General. Members are refused both as a missing workspace. |

## Follow-ups

None of these blocks the feature. Each should be its own issue linked from #409.

- **F1 (low), done:** `sweepGuestShares` runs on the Worker's hourly cron trigger, so expired
  ciphertext is dropped without waiting for an owner's list.
- **F2 (info), done:** migration 0090 adds the sweep's partial and ended-at indexes and an index on
  `owner_user_id` for `shareCounts`.
- **F3 (low), done:** text taken from a guest suggestion is quoted under a guest label in the
  owner's draft, and so in the sent message, per #409.
- **F4 (low), code done:** the cookieless guest origin is served behind `ADEA_GUEST_ORIGIN`, and
  the page clears `adea.guest-link.v1` and the share's binding once a link answers 404. The production configs declare `guest.octy.ink` as a Custom Domain and set
  `ADEA_GUEST_ORIGIN=https://guest.octy.ink`. The operator still needs to verify the deployment,
  DNS, CSP, cookie isolation, and a real guest link on that host.
- **F5 (low), done:** the per-workspace switch and the admin-visible audit trail (migration 0090).
- **F6 (acceptance evidence):** #409 still asks for a real-browser run of `/guest` under the CSP,
  packaged desktop owner evidence, and explicit E2E and telemetry canary tests (a marker string in
  the snapshot that must never appear in any relay request, row or log). The unit test above is a
  partial canary for the create request only.

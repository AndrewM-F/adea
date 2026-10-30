# Hosted Sim rehearsal account seed

`hosted-sim-seed.ts` creates one disposable, verified account and one empty
workspace with exactly the `hq` Agent Sim entitlement. It calls the normal
Better Auth sign-up and verification handlers in-process with the repository's
recording mail transport. No email is sent. This proves account, principal,
workspace, and entitlement wiring; it does not prove the hosted Worker, iframe,
private asset rendering, or the room/character-design surfaces.

Do not execute until the exact source has independent review and the three
cache-disabled Hyperdrive configs are verified to target `sim_rehearsal` with
the expected `sim_host`, `sim_app_runtime`, and `sim_auth_runtime` users. The
seed uses a direct TLS connection to the already-approved Railway rehearsal
service, pinned in source to `tokaido.proxy.rlwy.net:23573/sim_rehearsal`.
Never pass production credentials or a runtime role in place of the reviewed
operator login. The expected operator `current_user` is pinned in source to
`postgres`, and the helper verifies the connection is a login superuser on the
exact rehearsal endpoint/database. This is the existing database operator for
the one-time local seed process; its credential must remain Mac-local and must
never be placed in Worker bindings or app runtime configuration.

The helper has no CLI credential arguments. The Mac helper must load the
following values from its existing protected credential mechanism, with shell
tracing disabled:

| Setting                               | Meaning                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SIM_REHEARSAL_OPERATOR_DATABASE_URL` | Direct TLS URL for the reviewed, least-privilege operator connection to `sim_rehearsal`; the username must match the source-pinned operator role |
| `AUTH_DATABASE_URL`                   | Direct TLS URL for `sim_auth_runtime` on `sim_rehearsal`                                                                                         |
| `AUTH_SECRET`                         | Dedicated rehearsal app's generated test secret, supplied only through the protected local environment                                           |
| `SIM_SEED_OUTPUT_DIRECTORY`           | Absolute path for a new private mode-700 directory outside the checkout, under a trusted non-symlink parent                                      |

Use a fresh directory under a trusted parent. The script creates and pins the
directory inode, checks owner-only permissions, and stores a generated password
and atomic operation receipt there as mode-600 files. Do not create either file
manually. Example:

```sh
umask 077
export SIM_SEED_OUTPUT_DIRECTORY=/private/tmp/adea-sim-seed-run
bun scripts/hosted-sim-seed.ts
```

Before the first receipt is durably written, the helper checks the exact
database identities, role privileges, and whether `test@adea.dev` already
exists. It then creates a durable pending receipt before any account or app
database writes. A fixed PostgreSQL advisory transaction lock rejects a
concurrent seed run while the first operation is active. If a process stops
mid-run, rerun only with the same output directory: the receipt's operation ID
is used to reconcile the Better Auth account, app identity, workspace, and
`hq` grant. The account is adopted only when its operation marker and creation
time match the durable receipt. Workspace creation uses a stable idempotency
key. A completed receipt or a mismatched/incomplete filesystem state fails
closed and must be reconciled by recorded IDs before any manual cleanup.

Receipt-write and directory-sync failures stop the helper and print only the
known private directory path and stage. The tool does not log passwords,
cookies, verification tokens, database URLs, or raw database errors. Keep the
directory private and do not copy its contents into chat, CI logs, or the repo.

After live acceptance, revoke the exact `hq` grant first so launch codes and
sessions are ended, remove the empty workspace through its supported lifecycle,
remove the app identity/user and Better Auth account/session/verification rows
using the recorded IDs, then securely delete the private output directory.
Verify each cleanup by ID before removing the receipt. Keep the fixed rehearsal
teardown deadline and $5 cap; this seed does not authorize extending either.

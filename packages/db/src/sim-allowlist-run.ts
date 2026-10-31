import { createDatabase } from './connection'
import { migrationConnection } from './migration-target'
import { grantSimAllowlist, revokeSimAllowlist } from './sim-allowlist'
import {
  parseSimAllowlistRequest,
  runSimAllowlistRequest,
  type OwnedWorkspace,
} from './sim-allowlist-cli'

// Entry point of the "Sim allowlist" workflow: binds the operator request to the production
// database through the migration role. The logic lives in sim-allowlist-cli.ts.
const request = parseSimAllowlistRequest(process.env)
const target = migrationConnection()
const connection = createDatabase(target.connectionUrl, target.options)
try {
  await runSimAllowlistRequest(request, {
    ownedWorkspaces: (ownerEmail) => connection.client<OwnedWorkspace[]>`
      SELECT w.id, w.name
      FROM app.workspaces w
      JOIN app.auth_identities ai
        ON ai.user_id = w.owner_user_id AND ai.provider = 'better-auth' AND ai.revoked_at IS NULL
      JOIN auth."user" u ON u.id::text = ai.subject
      WHERE lower(u.email) = lower(${ownerEmail})
        AND w.deleted_at IS NULL
        AND w.deletion_requested_at IS NULL
      ORDER BY w.created_at`,
    change: (action, scope) =>
      action === 'grant'
        ? grantSimAllowlist(connection.db, scope)
        : revokeSimAllowlist(connection.db, scope),
    log: (line) => console.log(line),
  })
} finally {
  await connection.close()
}

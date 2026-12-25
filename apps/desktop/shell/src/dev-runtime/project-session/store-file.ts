// Where one scope's project and session store is.
import { join } from 'node:path'

import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import { sha256Text } from '../sha256-text'

const AUTHORITY_STORE_DIRECTORY = join('dev-runtime', 'project-session')
/** v2 partitions carry the schema version in their file name, so a v1
 * `authority.sqlite3` / `authority-<digest>.sqlite3` file is never opened. */
const AUTHORITY_STORE_PREFIX = 'authority-v2-'

function scopeKey(scope: Scope): string {
  return JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId])
}

/**
 * One durable file belongs to one authority scope and schema version. The v2
 * name differs from every v1 file name, so opening v2 never reads, rewrites,
 * or deletes a v1 database; v1 rows are left on disk unread.
 */
export function authorityStoreFile(dataDir: string, scope: Scope): string {
  return join(
    dataDir,
    AUTHORITY_STORE_DIRECTORY,
    `${AUTHORITY_STORE_PREFIX}${sha256Text(scopeKey(scope))}.sqlite3`
  )
}

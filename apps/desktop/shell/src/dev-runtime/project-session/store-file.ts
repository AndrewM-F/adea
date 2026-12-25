// Where one scope's project and session store is, and how a damaged one is brought back.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import {
  goodCopyPath,
  placeGoodCopy,
  putBackStore,
  setAsideStore,
  type KeptStore,
} from '../../store-good-copy'
import { DevAuthorityError } from '../authority'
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

let broughtBack: KeptStore | undefined

/** The store this start brought back from its last good copy, told once. */
export function takeBroughtBackStore(): KeptStore | undefined {
  const kept = broughtBack
  broughtBack = undefined
  return kept
}

/**
 * Reads the store; a damaged one is set aside whole and its last good copy is read in its place.
 * Without a copy that reads, the damaged store goes back where it was and stays refused. A store of a
 * newer version, or one out of reach just now, is not damaged and is never replaced.
 */
export function readOrBringBack<T>(file: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof DevAuthorityError) || error.code !== 'corrupt_state') throw error
    if (!existsSync(goodCopyPath(file))) throw error
    const kept = setAsideStore(file)
    try {
      const copyFrom = placeGoodCopy(file)
      const value = read()
      if (copyFrom) broughtBack = { kept, copyFrom }
      return value
    } catch {
      putBackStore(file, kept)
      throw error
    }
  }
}

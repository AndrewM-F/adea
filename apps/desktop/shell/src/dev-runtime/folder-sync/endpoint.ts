// The two ends of a round (adea#317): this computer's own folder, read and written directly, and
// the other machine's, reached through the paired link's sealed `peer.sync.*` requests. Both offer
// the same operations, so the round never asks which end it holds.
import {
  FOLDER_SYNC_MANIFEST_PAGE,
  FOLDER_SYNC_MAX_FILES,
  parseFolderSyncEntry,
  parseFolderSyncGitHead,
  folderSyncPath,
  isFolderSyncId,
  isGitCommitId,
  isSha256,
  type FolderSyncApplyAnswer,
  type FolderSyncBundleAnswer,
  type FolderSyncEntry,
  type FolderSyncManifestPage,
} from '../../../../../../packages/types/src/folder-sync'
import type { PeerDevAnswer } from '../../../../../../packages/types/src/peer-dev-answer'
import type { PeerDevRequest } from '../../../../../../packages/types/src/peer-dev'
import {
  FolderSyncError,
  type FolderManifest,
  type FolderSyncErrorCode,
  type FolderSyncRoot,
} from './root'

export type SyncEndpoint = Omit<FolderSyncRoot, 'root' | 'close' | 'committed'>

/** Why the other machine did not answer: the pair's state while that lasts. */
export class FolderSyncLinkError extends Error {
  constructor(
    readonly state: 'offline' | 'stopped' | 'failed',
    readonly code: string
  ) {
    super(code)
    this.name = 'FolderSyncLinkError'
  }
}

/** Splits one manifest into the pages `peer.sync.manifest` answers. */
export function manifestPages(manifest: FolderManifest): FolderSyncManifestPage[] {
  const pages: FolderSyncManifestPage[] = []
  for (let index = 0; index === 0 || index < manifest.entries.length;) {
    const entries = manifest.entries.slice(index, index + FOLDER_SYNC_MANIFEST_PAGE)
    pages.push({
      entries,
      ...(index === 0 && manifest.git ? { git: manifest.git } : {}),
      ...(index === 0 && manifest.tooLarge.length > 0
        ? { tooLarge: manifest.tooLarge.slice(0, 200) }
        : {}),
    })
    index += FOLDER_SYNC_MANIFEST_PAGE
    if (index >= manifest.entries.length) break
  }
  return pages
}

const SYNC_CODES: ReadonlySet<string> = new Set<FolderSyncErrorCode>([
  'changed',
  'not_found',
  'too_large',
  'invalid',
  'not_git',
  'too_many_files',
  'unwritable',
  'unavailable',
])

/**
 * The other machine's folder for one pair. `send` carries one sealed request over the link
 * (direct-machines.ts `peerDev`). A refusal of the link itself throws FolderSyncLinkError; a
 * refusal by the folder (`changed`, `not_found`, ...) throws FolderSyncError, as the local end
 * would.
 */
export function createPeerSyncEndpoint(input: {
  pairId: string
  send: (request: PeerDevRequest) => Promise<PeerDevAnswer>
}): SyncEndpoint {
  const call = async (operation: PeerDevRequest['operation'], body: Record<string, unknown>) => {
    const answer = await input.send({ v: 1, operation, body: { pairId: input.pairId, ...body } })
    if (answer.kind === 'refused') {
      if (answer.reason === 'revoked' || answer.reason === 'no_grant' || answer.reason === 'view')
        throw new FolderSyncLinkError('stopped', answer.code)
      if (answer.reason === 'outdated' || answer.reason === 'invalid')
        throw new FolderSyncLinkError('failed', answer.code)
      throw new FolderSyncLinkError('offline', answer.code)
    }
    const answered = answer.body as { ok?: unknown; value?: unknown; code?: unknown } | null
    if (answer.status === 200 && answered?.ok === true) return answered.value
    const code = typeof answered?.code === 'string' ? answered.code : 'unavailable'
    if (code === 'closed') throw new FolderSyncLinkError('stopped', 'FOLDER_SYNC_CLOSED')
    if (SYNC_CODES.has(code)) throw new FolderSyncError(code as FolderSyncErrorCode)
    // An Adea there from before folder sync does not know these requests.
    if (answer.status === 400 || answer.status === 404)
      throw new FolderSyncLinkError('failed', 'FOLDER_SYNC_UNSUPPORTED')
    if (answer.status === 429 || answer.status >= 500)
      throw new FolderSyncLinkError('offline', code)
    throw new FolderSyncLinkError('failed', code)
  }
  const malformed = () => new FolderSyncLinkError('failed', 'FOLDER_SYNC_MALFORMED')

  return {
    async manifest() {
      const entries: FolderSyncEntry[] = []
      let git: FolderManifest['git']
      let tooLarge: string[] = []
      let cursor: string | undefined
      for (let page = 0; ; page++) {
        const value = (await call('peer.sync.manifest', cursor ? { cursor } : {})) as {
          entries?: unknown
          next?: unknown
          git?: unknown
          tooLarge?: unknown
        } | null
        if (!value || !Array.isArray(value.entries)) throw malformed()
        // The limit the other machine keeps for its own folder, so a listing always ends.
        if (entries.length + value.entries.length > FOLDER_SYNC_MAX_FILES)
          throw new FolderSyncError('too_many_files')
        for (const raw of value.entries) {
          const entry = parseFolderSyncEntry(raw)
          if (!entry) throw malformed()
          entries.push(entry)
        }
        if (page === 0) {
          if (value.git !== undefined) {
            git = parseFolderSyncGitHead(value.git)
            if (!git) throw malformed()
          }
          if (Array.isArray(value.tooLarge))
            tooLarge = value.tooLarge.filter((path): path is string => !!folderSyncPath(path))
        }
        if (value.next === undefined) break
        if (typeof value.next !== 'string' || value.entries.length === 0) throw malformed()
        cursor = value.next
      }
      return { entries, tooLarge, ...(git ? { git } : {}) }
    },
    async read(source, offset) {
      const value = (await call('peer.sync.read', { source, offset })) as {
        data?: unknown
        size?: unknown
      } | null
      if (typeof value?.data !== 'string' || typeof value.size !== 'number') throw malformed()
      return { data: new Uint8Array(Buffer.from(value.data, 'base64')), size: value.size }
    },
    async write(chunk) {
      const value = (await call('peer.sync.write', {
        upload: chunk.upload,
        offset: chunk.offset,
        data: Buffer.from(chunk.data).toString('base64'),
        size: chunk.size,
        sha256: chunk.sha256,
        target: chunk.target,
      })) as { done?: unknown } | null
      if (typeof value?.done !== 'boolean') throw malformed()
      return { done: value.done }
    },
    async remove(path, base) {
      await call('peer.sync.delete', { path, base })
    },
    async bundleSince(branch, base) {
      const value = (await call('peer.sync.bundle', { branch, base })) as FolderSyncBundleAnswer
      if (!value || typeof value !== 'object') throw malformed()
      if (value.result === 'bundle') {
        if (
          !isFolderSyncId(value.bundle) ||
          !isGitCommitId(value.head) ||
          !isSha256(value.sha256) ||
          typeof value.size !== 'number'
        )
          throw malformed()
        return value
      }
      if (!['same', 'diverged', 'other_branch'].includes(value.result)) throw malformed()
      return value
    },
    async apply(upload, branch, from, to) {
      const value = (await call('peer.sync.apply', {
        upload,
        branch,
        from,
        to,
      })) as FolderSyncApplyAnswer
      if (
        !value ||
        !['applied', 'diverged', 'other_branch', 'unmerged', 'kept_stash', 'changed'].includes(
          value.result
        )
      )
        throw malformed()
      return value
    },
  }
}

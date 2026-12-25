// This machine's side of folder sync (adea#317): the `peer.sync.*` requests a machine that
// controls it sends for a pair. Serve (or the account relay) already opened the sealed request,
// checked the sender's grant and its tier (`full` only); peer-host.ts hands the request here with
// the caller the grant named.
//
// A pair starts with `peer.sync.open`, which names a project here: this machine records the pair
// against that one controller and that one project (store.ts `accepted`). Every later request
// must come from the same controller for a pair it holds, and reaches only that project's folder.
// Turning the pair Off here removes the record, and the next request is refused with `closed`.
import { join } from 'node:path'

import {
  parseFolderSyncPeerRequest,
  type FolderSyncManifestPage,
} from '../../../../../../packages/types/src/folder-sync'
import type { PeerDevRequest } from '../../../../../../packages/types/src/peer-dev'
import type { PeerDevCaller } from '../../pi-device/direct-dev'
import { manifestPages } from './endpoint'
import { createFolderSyncRoot, FolderSyncError, type FolderSyncRoot } from './root'
import { FolderSyncStoreError, type FolderSyncAcceptedStore } from './store'

type Answer = Readonly<{ status: number; body: unknown }>

/** How long the pages of one manifest stay for the asking machine to read them. */
const SNAPSHOT_TTL_MS = 2 * 60_000

const ok = (value: unknown): Answer => ({ status: 200, body: { ok: true, value } })
const no = (code: string, status = 200): Answer => ({ status, body: { ok: false, code } })

export type FolderSyncPeerHost = Readonly<{
  handle(request: PeerDevRequest, caller: PeerDevCaller): Promise<Answer>
  /** Drops what an ended pair staged here. */
  forget(pairId: string): void
}>

export function createFolderSyncPeerHost(input: {
  accepted: FolderSyncAcceptedStore
  /** The canonical folder of one of this machine's own projects, or undefined. */
  projectRoot: (projectId: string) => string | undefined
  /** Where bundles are staged: this app's data, never the folder. */
  stagingDir: string
  now?: () => number
}): FolderSyncPeerHost {
  const now = input.now ?? Date.now
  const roots = new Map<string, FolderSyncRoot>()
  const snapshots = new Map<string, { id: string; pages: FolderSyncManifestPage[]; at: number }>()

  const forget = (pairId: string) => {
    roots.get(pairId)?.close()
    roots.delete(pairId)
    snapshots.delete(pairId)
  }

  const rootFor = (pairId: string, projectId: string): FolderSyncRoot | undefined => {
    const path = input.projectRoot(projectId)
    if (!path) return undefined
    let root = roots.get(pairId)
    if (root && root.root !== path) {
      forget(pairId)
      root = undefined
    }
    if (!root) {
      root = createFolderSyncRoot({
        root: path,
        stagingDir: join(input.stagingDir, pairId),
        now,
      })
      roots.set(pairId, root)
    }
    return root
  }

  const handle: FolderSyncPeerHost['handle'] = async (request, caller) => {
    const parsed = parseFolderSyncPeerRequest(request.operation, request.body)
    if (!parsed) return no('invalid', 400)
    if (caller.access !== 'full') return no('closed')
    try {
      if (parsed.operation === 'peer.sync.open') {
        const held = input.accepted.find(parsed.pairId)
        if (held && held.peerId !== caller.peerId) return no('invalid')
        const root = rootFor(parsed.pairId, parsed.projectId)
        if (!root) return no('not_found')
        const at = new Date(now()).toISOString()
        input.accepted.put({
          pairId: parsed.pairId,
          mode: parsed.mode,
          projectId: parsed.projectId,
          peerId: caller.peerId,
          peerLabel: caller.peerLabel.slice(0, 128) || 'Another machine',
          path: root.root,
          acceptedAt: held?.acceptedAt ?? at,
          lastSeenAt: at,
        })
        return ok({ path: root.root })
      }
      const pair = input.accepted.find(parsed.pairId)
      if (!pair || pair.peerId !== caller.peerId) {
        forget(parsed.pairId)
        return no('closed')
      }
      if (parsed.operation === 'peer.sync.close') {
        input.accepted.remove(parsed.pairId)
        forget(parsed.pairId)
        return ok({ closed: true })
      }
      const root = rootFor(parsed.pairId, pair.projectId)
      if (!root) return no('closed')
      if (pair.path !== undefined && pair.path !== root.root) {
        // The project moved to another folder: what is missing from it was never deleted, so the
        // pair ends here rather than carry that to the other machine.
        input.accepted.remove(parsed.pairId)
        forget(parsed.pairId)
        return no('closed')
      }
      switch (parsed.operation) {
        case 'peer.sync.manifest': {
          if (parsed.cursor === undefined) {
            const pages = manifestPages(await root.manifest())
            const id = crypto.randomUUID().slice(0, 8)
            snapshots.set(parsed.pairId, { id, pages, at: now() })
            input.accepted.put({
              ...pair,
              path: root.root,
              lastSeenAt: new Date(now()).toISOString(),
            })
            return ok({ ...pages[0], ...(pages.length > 1 ? { next: `${id}:1` } : {}) })
          }
          const [id, index] = parsed.cursor.split(':')
          const snapshot = snapshots.get(parsed.pairId)
          const page = Number(index)
          if (
            !snapshot ||
            snapshot.id !== id ||
            now() - snapshot.at > SNAPSHOT_TTL_MS ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page >= snapshot.pages.length
          )
            return no('changed')
          return ok({
            ...snapshot.pages[page],
            ...(page + 1 < snapshot.pages.length ? { next: `${id}:${page + 1}` } : {}),
          })
        }
        case 'peer.sync.read': {
          const chunk = await root.read(parsed.source, parsed.offset)
          return ok({ data: Buffer.from(chunk.data).toString('base64'), size: chunk.size })
        }
        case 'peer.sync.write':
          return ok(
            await root.write({
              upload: parsed.upload,
              offset: parsed.offset,
              data: new Uint8Array(Buffer.from(parsed.data, 'base64')),
              size: parsed.size,
              sha256: parsed.sha256,
              target: parsed.target,
            })
          )
        case 'peer.sync.delete':
          await root.remove(parsed.path, parsed.base)
          return ok({ deleted: true })
        case 'peer.sync.bundle':
          return ok(await root.bundleSince(parsed.branch, parsed.base))
        case 'peer.sync.apply':
          return ok(await root.apply(parsed.upload, parsed.branch, parsed.from, parsed.to))
      }
    } catch (error) {
      if (error instanceof FolderSyncError) return no(error.code)
      if (error instanceof FolderSyncStoreError) return no('unavailable', 503)
      return no('unavailable', 503)
    }
  }

  return { handle, forget }
}

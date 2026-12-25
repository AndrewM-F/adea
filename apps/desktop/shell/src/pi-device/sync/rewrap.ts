// The primary device's half of a content key rotation (adea-ai/adea#1866): every live version in
// the sync log, in every namespace and whoever wrote it (a browser session included), gets its
// data key sealed again under the newest content key version, so objects stay readable once the
// older versions leave the window the relay keeps for each device. A `rewrap` entry is an ordinary
// signed append; the object is never uploaded again.
//
// The view it works from is kept beside the folder state (components/pi-sync/<ws>.heads.json):
// per item its namespace and the heads that no later entry replaces, with each put's object and
// sealed data key. It holds no path and no content. It follows the folder engine's pulls while
// they are contiguous with it, and reads the log itself only to catch up (its first run included).
import { join } from 'node:path'

import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  compareSyncHlc,
  type SyncHlc,
  type SyncNamespace,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  DeviceSyncRequestError,
  type createDeviceSync,
  type DeviceSyncBase,
  type OpenedSyncEntry,
} from '@adea-ai/api-client/device-sync'
import { codeOf, isOffline } from './engine'
import { createPiSyncStateWriter, readLogView } from './state'

/** Rewrap entries written per round at most; the rest follow in the next rounds. */
export const PI_SYNC_REWRAP_BATCH = 64

export type PiSyncRewrapClient = Pick<
  ReturnType<typeof createDeviceSync>,
  'pull' | 'rewrap' | 'contentKeyVersion'
>

type Head =
  | { entryId: string; kind: 'delete' }
  | {
      entryId: string
      kind: 'put'
      objectId: string
      dataKey: ContentSeal
      /** The clock of the rewrap whose data key this holds, when one replaced the put's own. */
      rewrapHlc?: SyncHlc
    }

type HeadsView = {
  version: 1
  /** The highest log seq folded into the view. */
  cursor: number
  items: Record<string, { namespace: SyncNamespace; heads: Head[] }>
}

export function piSyncHeadsPath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.heads.json`)
}

const emptyView = (): HeadsView => ({ version: 1, cursor: 0, items: {} })
const isWhole = (view: HeadsView) =>
  Number.isSafeInteger(view.cursor) && typeof view.items === 'object' && view.items !== null

/** Folds entries, in log order, onto the view's heads. */
function fold(view: HeadsView, entries: readonly OpenedSyncEntry[]) {
  for (const entry of entries) {
    const item = view.items[entry.itemId]
    if (entry.kind === 'rewrap') {
      const head = item?.heads.find(
        (candidate) => candidate.kind === 'put' && candidate.objectId === entry.objectId
      )
      if (
        head?.kind === 'put' &&
        (!head.rewrapHlc || compareSyncHlc(entry.hlc, head.rewrapHlc) > 0)
      ) {
        head.dataKey = entry.dataKey
        head.rewrapHlc = entry.hlc
      }
      continue
    }
    if (item?.heads.some((head) => head.entryId === entry.entryId)) continue
    const heads: Head[] = [
      ...(item?.heads ?? []).filter((head) => !entry.parents.includes(head.entryId)),
      entry.kind === 'put'
        ? {
            entryId: entry.entryId,
            kind: 'put',
            objectId: entry.objectId,
            dataKey: entry.dataKey,
          }
        : { entryId: entry.entryId, kind: 'delete' },
    ]
    // An item with nothing but deletes left has no object to keep readable.
    if (heads.some((head) => head.kind === 'put'))
      view.items[entry.itemId] = { namespace: entry.namespace, heads }
    else delete view.items[entry.itemId]
  }
}

/** Whether a failed rewrap says something about every item: no connection, no access, a busy Adea. */
const stopsEveryItem = (error: unknown) =>
  isOffline(error) ||
  (error instanceof DeviceSyncRequestError &&
    (error.status >= 500 || [401, 403, 408, 429].includes(error.status)))

export function createPiSyncRewrapper(
  options: Readonly<{ statePath: string; log?: (code: string) => void }>
) {
  const log = options.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  let view: HeadsView | undefined
  // The furthest log seq the folder engine has read, so the view only reads the log when behind.
  let seen: number | undefined
  const current = () => (view ??= readLogView(options.statePath, isWhole, emptyView, log))
  // The view holds every live item in the log, a few MB for 10,000 items, and was written whole
  // with a synchronous fsync after every pull and every rewrap. Now a change only marks it, and
  // each rewrap call writes it once at its end, off the main thread. A change not yet written when
  // the process dies costs nothing: the view on disk holds its heads and the cursor they reach, and
  // reads the log forward from there, this device's own rewrap entries included.
  const writer = createPiSyncStateWriter(options.statePath)
  let dirty = false
  const save = () => {
    dirty = true
  }
  async function flush() {
    if (!view || !dirty) return
    dirty = false
    writer.write(`${JSON.stringify(view)}\n`)
    try {
      await writer.idle()
    } catch (error) {
      dirty = true
      throw error
    }
  }

  // Versions that could not be rewrapped, passed over until every other one had its turn.
  const failed = new Set<string>()

  async function rewrapBatch(state: HeadsView, sync: PiSyncRewrapClient): Promise<boolean> {
    const newest = await sync.contentKeyVersion()
    if (newest === undefined) return false
    let written = 0
    let tried = 0
    for (const [itemId, item] of Object.entries(state.items))
      for (const head of item.heads) {
        if (head.kind !== 'put' || head.dataKey.ckv >= newest) continue
        if (failed.has(head.entryId)) continue
        if (tried >= PI_SYNC_REWRAP_BATCH) return written > 0
        tried += 1
        try {
          const rewrapped = await sync.rewrap(item.namespace, itemId, head)
          head.dataKey = rewrapped.dataKey
          head.rewrapHlc = rewrapped.hlc
          written += 1
          save()
        } catch (error) {
          log(codeOf(error))
          if (stopsEveryItem(error)) return written > 0
          failed.add(head.entryId)
        }
      }
    failed.clear()
    return written > 0
  }

  return {
    /**
     * Entries the folder engine pulled after `from`; kept when they continue the view. A pull that
     * adopted a checkpoint resets the view to its heads at `base.throughSeq`, then folds the tail.
     */
    observe(entries: readonly OpenedSyncEntry[], from: number, to: number, base?: DeviceSyncBase) {
      const state = current()
      seen = Math.max(seen ?? 0, to)
      if (base) {
        state.items = {}
        fold(state, base.heads)
        state.cursor = to
        fold(state, entries)
        save()
        return
      }
      if (state.cursor !== from || to <= from) return
      fold(state, entries)
      state.cursor = to
      save()
    },

    /**
     * Catches the view up with the log, then rewraps every live version sealed under an older
     * content key version than the newest one, up to a batch. True when it wrote anything.
     */
    async rewrap(sync: PiSyncRewrapClient): Promise<boolean> {
      try {
        const state = current()
        if (seen === undefined || state.cursor < seen) {
          const pulled = await sync.pull(state.cursor)
          if (pulled.base) {
            state.items = {}
            fold(state, pulled.base.heads)
          }
          fold(state, pulled.entries)
          state.cursor = pulled.cursor
          save()
          // The primary derives every version it made; one it lacks means its key state is behind.
          if (pulled.waitingForKey) return false
        }
        return await rewrapBatch(state, sync)
      } finally {
        // A failed write fails the round, as a synchronous one did; the next call writes it again.
        await flush()
      }
    },
  }
}

export type PiSyncRewrapper = ReturnType<typeof createPiSyncRewrapper>

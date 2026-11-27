import { createSignal } from 'solid-js'
import type { ApiLeadTurnChild } from '@adea-ai/api-client'
import {
  leadChildJobsRead,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'

/**
 * The latest child-jobs read per lead turn, shared by everything that shows that turn's children:
 * the conversation's inline block and the Agent view's Threads panel show the same read.
 *
 * Reads are ordered by when they were asked, and each child by its own revision. A read asked
 * later sets the list, but a child it carries at an older revision than one already held keeps the
 * newer one; a read asked earlier that answers later still brings in any child it carries at a
 * newer revision. A child's newer revision is never replaced by an older one, whatever order the
 * answers arrive in (row 2 of the 2026-11-27 Mac cert: the block kept `dispatched` while reads
 * listed the child `running`).
 */
type Held = Readonly<{ asked: number; read: LeadChildJobsRead }>
const [sharedReads, setSharedReads] = createSignal<Readonly<Record<string, Held>>>({})
let asked = 0

const readKey = (workspaceId: string, intentId: string) => `${workspaceId}\u0000${intentId}`

const revisionOf = (child: ApiLeadTurnChild) =>
  typeof child.revision === 'number' && Number.isFinite(child.revision) ? child.revision : -1

/** The newer of two observations of one child: the higher revision, else the later-asked one. */
function newerChild(later: ApiLeadTurnChild, earlier: ApiLeadTurnChild): ApiLeadTurnChild {
  return revisionOf(earlier) > revisionOf(later) ? earlier : later
}

/** Joins two reads of one turn: the later-asked one's list, each child at its newest revision. */
function mergeLeadChildReads(
  later: LeadChildJobsRead,
  earlier: LeadChildJobsRead
): LeadChildJobsRead {
  if (later.availability !== 'available' || earlier.availability !== 'available') return later
  const earlierById = new Map(earlier.children.map((child) => [child.delegationId, child]))
  const children = later.children.map((child) => {
    const other = earlierById.get(child.delegationId)
    earlierById.delete(child.delegationId)
    return other ? newerChild(child, other) : child
  })
  // A child is never removed once started: one only the earlier read listed is kept.
  const extra = [...earlierById.values()]
  const merged = extra.length ? [...children, ...extra] : children
  if (
    merged.length === later.children.length &&
    merged.every((child, index) => child === later.children[index])
  )
    return later
  return {
    ...later,
    children: merged,
    totalChildren: Math.max(later.totalChildren, earlier.totalChildren, merged.length),
  }
}

function recordRead(key: string, order: number, read: LeadChildJobsRead) {
  setSharedReads((current) => {
    const held = current[key]
    if (!held) return { ...current, [key]: { asked: order, read } }
    const next =
      held.asked > order
        ? { asked: held.asked, read: mergeLeadChildReads(held.read, read) }
        : { asked: order, read: mergeLeadChildReads(read, held.read) }
    return next.read === held.read && next.asked === held.asked
      ? current
      : { ...current, [key]: next }
  })
}

/** The shared read of one lead turn's children, or null before any answered. */
export function leadChildSharedRead(
  workspaceId: string | undefined,
  intentId: string | undefined
): LeadChildJobsRead | null {
  if (!workspaceId || !intentId) return null
  return sharedReads()[readKey(workspaceId, intentId)]?.read ?? null
}

/**
 * Reads one lead turn's children into the shared reads. The read is the turn's, not the caller's:
 * it lands even when whatever asked was unmounted meanwhile. The turn's controls remount the
 * inline block as they update, and dropping those reads kept a running child unlisted until the
 * lead ended (adea#4, row 1d of the 2026-11-27 cert: 21 reads, each listing the child running,
 * none shown).
 */
export async function readLeadChildren(
  client: LeadChildJobsPort,
  workspaceId: string,
  intentId: string
): Promise<void> {
  const key = readKey(workspaceId, intentId)
  const order = ++asked
  try {
    const response = await client.getLeadTurnChildren(workspaceId, intentId, { limit: 50 })
    recordRead(key, order, leadChildJobsRead(response))
  } catch {
    recordRead(key, order, {
      availability: 'unavailable',
      message: 'Child jobs could not be read right now. Refresh to try again.',
    })
  }
}

const SETTLED: ReadonlySet<ApiLeadTurnChild['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
])

/**
 * Whether a read lists a child that has not ended (requested, dispatched, running, awaiting input,
 * or held for manual intervention). Such a child keeps running after its lead ends or is stopped,
 * so its jobs are read until every listed child has ended, whatever the lead's own state.
 */
export function leadChildrenUnsettled(read: LeadChildJobsRead | null): boolean {
  return (
    read?.availability === 'available' && read.children.some((child) => !SETTLED.has(child.state))
  )
}

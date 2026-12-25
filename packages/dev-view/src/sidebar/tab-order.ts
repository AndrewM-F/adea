/*
 * The order of a project's session tabs. Tabs keep the place they first had, and a new session's
 * tab opens at the right end (Andrew, Dec 11): the sidebar lists sessions by latest activity, which
 * would move a new tab to the front and shuffle the rest whenever one of them did something. The
 * order is kept per project on this device.
 */

import { browserStorage } from '@adea-ai/state/persisted-storage'

const ORDER_KEY = 'adea:dev-tab-order:v1'
/** Ids kept per project beyond the tabs on show (sessions that come back after a reload). */
const MAX_REMEMBERED = 200

type OrderStorage = Pick<Storage, 'getItem' | 'setItem'>

export type TabOrder = Readonly<{
  /**
   * `ids` (a project's tabs, in any order) in their kept order: ids seen before keep their place,
   * new ones follow at the end in the order given.
   */
  arrange(projectId: string, ids: readonly string[]): readonly string[]
  /** `to` takes `from`'s place: the same tab under a new id (a closed tab's worktree row). */
  replace(projectId: string, from: string, to: string): void
}>

export function createTabOrder(storage: OrderStorage | undefined = browserStorage()): TabOrder {
  let orders: Record<string, readonly string[]> | undefined
  const stored = (): Record<string, readonly string[]> => {
    const read: Record<string, readonly string[]> = {}
    try {
      const parsed: unknown = JSON.parse(storage?.getItem(ORDER_KEY) ?? '{}')
      if (parsed && typeof parsed === 'object')
        for (const [project, ids] of Object.entries(parsed))
          if (Array.isArray(ids)) read[project] = ids.filter((id) => typeof id === 'string')
    } catch {
      return {}
    }
    return read
  }
  const load = () => (orders ??= stored())
  const save = (projectId: string, next: readonly string[]) => {
    load()[projectId] = next
    try {
      // Another window may have kept other projects' orders since this one read them.
      storage?.setItem(ORDER_KEY, JSON.stringify({ ...stored(), [projectId]: next }))
    } catch {
      // Storage can be blocked; the order still holds for this run.
    }
  }
  return {
    replace(projectId, from, to) {
      const kept = load()[projectId] ?? []
      const at = kept.indexOf(from)
      if (at < 0 || from === to) return
      save(
        projectId,
        kept.flatMap((id, index) => (index === at ? [to] : id === to ? [] : [id]))
      )
    },
    arrange(projectId, ids) {
      const kept = load()[projectId] ?? []
      const known = new Set(kept)
      const added = ids.filter((id) => !known.has(id))
      const present = new Set(ids)
      // Ids not on show now keep their place, so a session that comes back (a slow first load)
      // returns where it was; past the cap the oldest of them are forgotten.
      let next = added.length > 0 ? [...kept, ...added] : kept
      while (next.length > MAX_REMEMBERED) {
        const stale = next.findIndex((id) => !present.has(id))
        if (stale < 0) break
        next = next.toSpliced(stale, 1)
      }
      const arranged = next.filter((id) => present.has(id))
      if (next.length !== kept.length || next.some((id, index) => id !== kept[index]))
        save(projectId, next)
      return arranged
    },
  }
}

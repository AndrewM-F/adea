/* The machine-local conversations of Agent view's list: which show, in what state, and their menu.
 * Part of the sidebar, so of the app's start: what a menu item does is loaded when it is chosen. */
import type { RoamRole } from '@adea-ai/types/roam/people'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import type { StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import type { NavMenuItem, NavMenuItemId } from '@adea-ai/workspace-nav/adapters'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

import type { RoamHost, RoamOpened } from './session-host'

/** An agent waits for the person's answer: the word and the mark that Octy's turns use. */
export const ROAM_NEEDS_YOU = { tone: 'warning', label: 'Needs you' } as const

type RowStatus = Readonly<{ tone: StatusTone; label: string }>

/** What a row says beside its name. Unread is not here: every conversation marks it the same way. */
export function roamRowStatus(
  status: RoamSessionRow['status'],
  needsYou: boolean
): RowStatus | undefined {
  if (needsYou) return ROAM_NEEDS_YOU
  if (status === 'failed') return { tone: 'danger', label: 'Failed' }
  return status === 'working' ? { tone: 'pending', label: 'Working' } : undefined
}

const MENU: readonly NavMenuItem[] = [
  { id: 'rename', label: 'Rename' },
  { id: 'invite', label: 'Invite to follow' },
  { id: 'archive', label: 'Archive' },
  { id: 'delete', label: 'Delete', destructive: true, separatorBefore: true },
]

/** What this person may do with a conversation, by their role in it. */
export function roamSessionMenu(role: RoamRole): readonly NavMenuItem[] {
  if (role === 'admin') return MENU
  return role === 'editor' ? MENU.filter(({ id }) => id !== 'invite') : []
}

export type RoamRowAction = Readonly<{ id: NavMenuItemId; session: RoamSessionRow }>

/** The conversations to list, without the ones being deleted or archived. */
export function createRoamRows(
  host: Accessor<Pick<RoamHost, 'sessions' | 'opened'> | undefined>,
  onOpen: (opened: RoamOpened) => void
) {
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set())
  const sessions = () => host()?.sessions.value()?.sessions
  const openId = () => {
    const opened = host()?.opened()
    return opened?.kind === 'session' ? opened.session : undefined
  }
  // Once Roam left it out, it is not hidden here any more: a restored one shows again.
  createEffect(sessions, (all) => {
    if (!all) return
    setHidden((now) => {
      const kept = [...now].filter((id) => all.some((row) => row.id === id))
      return kept.length === now.size ? now : new Set(kept)
    })
  })
  return {
    rows: createMemo(() => (sessions() ?? []).filter(({ id }) => !hidden().has(id))),
    openId,
    hide(id: string, gone: boolean) {
      // The open conversation leaves with its row.
      if (gone && openId() === id) onOpen({ kind: 'new' })
      setHidden((now) => {
        const next = new Set(now)
        if (gone) next.add(id)
        else next.delete(id)
        return next
      })
    },
  }
}

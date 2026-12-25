// What of Roam the Agent view shows, while the workspace's chats run on Pi Roam.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionList } from '@adea-ai/types/roam/sessions'
import { createEffect, createMemo, createSignal, untrack, type Accessor } from 'solid-js'

import type { RoamAgentOps, RoamListItem } from './areas'
import { followRoamOp, type RoamFollowed } from './session-follow'
import { createRoamRequests } from './waiting'

export type RoamSessionTarget = Readonly<{
  /** The session's id, which is its Roam workspace id. */
  session: string
  /** The session's own conversation when left out. */
  conversation?: string
  /** An entry of the conversation to show. */
  entry?: number
  /** The view beside the conversation to open, by its id in `areas.ts`. */
  side?: string
}>
export type RoamOpened =
  /** `text` goes into the message field, after what is there. */
  | Readonly<{ kind: 'new'; text?: string }>
  | (Readonly<{ kind: 'session' }> & RoamSessionTarget)
  | Readonly<{ kind: 'section'; section: string; item: RoamListItem }>

const [asked, setAsked] = createSignal<
  Readonly<{ workspaceId: string; opened: RoamOpened }> | undefined
>()

/** Opens a Roam session from any view. The caller shows Agent view; it takes the request when it
 * has this workspace and Roam is on. */
export function openRoamSession(workspaceId: string, target: RoamSessionTarget): void {
  setAsked({ workspaceId, opened: { kind: 'session', ...target } })
}

/** The same for an item of a section in `areas.ts`, such as an earlier conversation. */
export function openRoamItem(workspaceId: string, section: string, item: RoamListItem): void {
  setAsked({ workspaceId, opened: { kind: 'section', section, item } })
}

// The session this window has open, so that a reload opens it again. The window's own storage: it ends
// with the window, and another window keeps its own.
const KEPT = 'adea.roam.open-session'
type Kept = Readonly<{ workspaceId: string; session: string; conversation?: string }>

const readKept = (): Kept | undefined => {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEPT) ?? 'null') as Partial<Kept> | null
    if (typeof kept?.workspaceId !== 'string' || typeof kept.session !== 'string') return undefined
    return {
      workspaceId: kept.workspaceId,
      session: kept.session,
      ...(typeof kept.conversation === 'string' ? { conversation: kept.conversation } : {}),
    }
  } catch {
    return undefined
  }
}
const writeKept = (kept: Kept | undefined) => {
  try {
    if (kept) sessionStorage.setItem(KEPT, JSON.stringify(kept))
    else sessionStorage.removeItem(KEPT)
  } catch {
    // Without storage a reload starts at Home.
  }
}

export type RoamHost = Readonly<{
  /** Undefined while Roam is off for this workspace. */
  roam: Accessor<RoamConnection<RoamAgentOps> | undefined>
  sessions: RoamFollowed<RoamSessionList>
  /** The sessions whose agents wait for an answer of this person. */
  needsYou: Accessor<ReadonlySet<string>>
  hasUnread: Accessor<boolean>
  /** Every session up to the answer that is there now. */
  markAllRead(): Promise<void>
  opened: Accessor<RoamOpened | undefined>
  /** A reload is about to open the session that was open, once Roam has listed it. */
  reopening: Accessor<boolean>
  open(opened: RoamOpened | undefined): void
}>

export function createRoamHost(
  options: Readonly<{
    /** The workspace's Roam, undefined while its chats do not run there. */
    roam: Accessor<RoamConnection<RoamAgentOps> | undefined>
    workspaceId: Accessor<string | null | undefined>
    /** Something was asked for with `openRoamSession`: the view makes room for it. */
    onAsked: () => void
    /** False while the view shows something that a reload must not replace, such as the Task board. */
    mayReopen?: Accessor<boolean>
  }>
): RoamHost {
  const [opened, setOpened] = createSignal<RoamOpened>()
  // What a reload left, until it is opened, or the person goes somewhere or starts something.
  const [kept, setKept] = createSignal(readKept())
  // Memos: the host hands out its services and workspaces anew at any change, and an effect runs for
  // an equal value too, which would close what is open and start the watches over.
  const workspace = createMemo(options.workspaceId)
  const roam = createMemo(() => options.roam())
  const sessions = followRoamOp(roam, 'sessions.list', () => ({}))
  const open = (next: RoamOpened | undefined) => {
    setKept(undefined)
    setOpened(next)
    const workspaceId = untrack(workspace)
    writeKept(
      next?.kind === 'session' && workspaceId
        ? {
            workspaceId,
            session: next.session,
            ...(next.conversation ? { conversation: next.conversation } : {}),
          }
        : undefined
    )
  }
  // What is open belongs to its workspace.
  createEffect(workspace, (_now, before) => {
    if (before) open(undefined)
  })
  createEffect(
    () => {
      const request = asked()
      return request && request.workspaceId === workspace()
        ? { request, on: roam() !== undefined }
        : undefined
    },
    (here) => {
      if (!here) return
      setAsked(undefined)
      // A request made while Roam is off must not open something much later.
      if (!here.on) return
      options.onAsked()
      open(here.request.opened)
    }
  )
  const reopening = createMemo(() => {
    const last = kept()
    return last?.workspaceId === workspace() && options.mayReopen?.() !== false ? last : undefined
  })
  createEffect(
    () => {
      const list = sessions.value()
      const last = reopening()
      return list && last ? { list, last } : undefined
    },
    (here) => {
      if (!here) return
      const { session, conversation } = here.last
      setKept(undefined)
      if (untrack(opened)) return
      if (!here.list.sessions.some(({ id }) => id === session)) return writeKept(undefined)
      options.onAsked()
      open({ kind: 'session', session, ...(conversation ? { conversation } : {}) })
    }
  )
  const leave = () => setKept(undefined)
  // Roam can take a while to answer. Whoever began something else meanwhile is not taken away.
  createEffect(
    () => kept() !== undefined,
    (waiting) => {
      if (!waiting) return
      const once = { once: true, capture: true }
      document.addEventListener('pointerdown', leave, once)
      document.addEventListener('keydown', leave, once)
      return () => {
        document.removeEventListener('pointerdown', leave, once)
        document.removeEventListener('keydown', leave, once)
      }
    }
  )
  const requests = createRoamRequests(roam)
  return {
    roam,
    sessions,
    needsYou: createMemo(
      () =>
        new Set(
          requests().flatMap(({ canAnswer, from }) => (canAnswer && from ? [from.session] : []))
        )
    ),
    hasUnread: () => sessions.value()?.sessions.some(({ status }) => status === 'unread') ?? false,
    markAllRead: async () => {
      const connection = roam()
      if (!connection) return
      // One that works or failed can hold an answer nobody read too; its row says the other thing.
      const rows = (sessions.value()?.sessions ?? []).filter(({ status }) => status !== 'idle')
      await Promise.all(
        rows.map(({ id, answeredAt }) =>
          connection.call('sessions.markRead', { session: id, answeredAt })
        )
      )
    },
    opened: () => (roam() ? opened() : undefined),
    reopening: () => roam() !== undefined && reopening() !== undefined,
    open,
  }
}

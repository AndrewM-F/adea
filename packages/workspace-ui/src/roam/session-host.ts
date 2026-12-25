// What of Roam the Agent view shows, while the workspace's chats run on Pi Roam.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionList } from '@adea-ai/types/roam/sessions'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

import type { RoamAgentOps, RoamListItem } from './areas'
import { followRoamOp, type RoamFollowed } from './session-follow'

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
  | Readonly<{ kind: 'new' }>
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

export type RoamHost = Readonly<{
  /** Undefined while Roam is off for this workspace. */
  roam: Accessor<RoamConnection<RoamAgentOps> | undefined>
  sessions: RoamFollowed<RoamSessionList>
  opened: Accessor<RoamOpened | undefined>
  open(opened: RoamOpened | undefined): void
}>

export function createRoamHost(
  options: Readonly<{
    /** The workspace's Roam, undefined while its chats do not run there. */
    roam: Accessor<RoamConnection<RoamAgentOps> | undefined>
    workspaceId: Accessor<string | null | undefined>
    /** Something was asked for with `openRoamSession`: the view makes room for it. */
    onAsked: () => void
  }>
): RoamHost {
  const [opened, open] = createSignal<RoamOpened>()
  // Memos: the host hands out its services and workspaces anew at any change, and an effect runs for
  // an equal value too, which would close what is open and start the watches over.
  const workspace = createMemo(options.workspaceId)
  const roam = createMemo(() => options.roam())
  // What is open belongs to its workspace.
  createEffect(workspace, () => open(undefined))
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
  return {
    roam,
    sessions: followRoamOp(roam, 'sessions.list', () => ({})),
    opened: () => (roam() ? opened() : undefined),
    open,
  }
}

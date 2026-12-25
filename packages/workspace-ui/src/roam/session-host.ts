// What of Roam the Agent view shows, while this computer's own chats run on Pi Roam.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionList } from '@adea-ai/types/roam/sessions'
import { createEffect, createSignal, type Accessor } from 'solid-js'

import type { WorkspaceSettingsProvider } from '../platform'
import type { RoamAgentOps, RoamListItem } from './areas'
import { followRoamOp, type RoamFollowed } from './session-follow'

export type RoamSessionTarget = Readonly<{
  /** The session's id, which is its Roam workspace id. */
  session: string
  /** The session's own conversation when left out. */
  conversation?: string
  /** An entry of the conversation to show. */
  entry?: number
}>
export type RoamOpened =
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
    client: Pick<AgentHqApiClient, 'roam'>
    workspaceId: Accessor<string | null | undefined>
    /** The preference is read again each time the view comes back. */
    active: Accessor<boolean>
    settings: Accessor<Pick<WorkspaceSettingsProvider, 'load'> | undefined>
    /** Something was asked for with `openRoamSession`: the view makes room for it. */
    onAsked: () => void
  }>
): RoamHost {
  const [on, setOn] = createSignal(false)
  const [opened, open] = createSignal<RoamOpened>()
  createEffect(
    () => (options.active() ? options.settings() : undefined),
    (settings) => {
      if (!settings) return
      let current = true
      settings.load().then(
        ({ roamRuntime }) => {
          if (!current) return
          setOn(roamRuntime === true)
          // A request made while Roam is off must not open something much later.
          if (!roamRuntime) setAsked(undefined)
        },
        // Unreadable preferences leave Roam as it was, which is off at first.
        () => {}
      )
      return () => {
        current = false
      }
    }
  )
  // What is open belongs to its workspace.
  createEffect(options.workspaceId, () => open(undefined))
  const roam = () => {
    const workspaceId = options.workspaceId()
    return on() && workspaceId
      ? (options.client.roam(workspaceId) as unknown as RoamConnection<RoamAgentOps>)
      : undefined
  }
  createEffect(
    () => {
      const request = asked()
      return request && roam() && request.workspaceId === options.workspaceId()
        ? request
        : undefined
    },
    (request) => {
      if (!request) return
      setAsked(undefined)
      options.onAsked()
      open(request.opened)
    }
  )
  return {
    roam,
    sessions: followRoamOp(roam, 'sessions.list', () => ({})),
    opened: () => (roam() ? opened() : undefined),
    open,
  }
}

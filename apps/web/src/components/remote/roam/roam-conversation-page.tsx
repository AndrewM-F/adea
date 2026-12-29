import { createEffect, createSignal, Match, onSettled, Show, Switch, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { useNavigate } from '@tanstack/solid-router'
import { MonitorOff } from '@lucide/solid'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { RoamAgentView } from '@adea-ai/workspace-ui/roam/agent-view'
import { RoamNewSession } from '@adea-ai/workspace-ui/roam/new-session'
import { followRoamOp } from '@adea-ai/workspace-ui/roam/session-follow'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { remoteRoam, type RemoteRoamOps } from '../../../lib/remote-roam'
import {
  NEW_ROAM_SESSION,
  roamChannelId,
  type RoamSessionRef,
} from '../../../lib/remote-roam-conversations'
import { useKeptRoamDrafts } from '../offline/unsent-messages'
import { AgentPicker } from '../agents/agent-picker'
import { WaitingForApproval } from '../machines/waiting-for-approval'
import { RemotePage } from '../shell/remote-page'
import { useRemoteShell } from '../shell/remote-shell-context'

/** How often a visible page asks again for a machine that was away. */
const AGAIN_MS = 15_000
/** Someone waiting for an approval looks at both screens. */
const ASKING_AGAIN_MS = 3000

/**
 * One Pi Roam conversation (adea#472): it stays on the person's machine, and this page follows it
 * there through the encrypted relay. While the machine is away the page says so and comes back by
 * itself; it never opens another machine instead.
 */
export function RoamConversationPage(props: { workspaceId: string; at: RoamSessionRef }) {
  const navigate = useNavigate()
  const [picking, setPicking] = createSignal(false)
  const [standing, { refetch }] = createAsyncResource(
    () => ({ workspaceId: props.workspaceId, machineId: props.at.machineId }),
    ({ workspaceId, machineId }) => remoteRoam.standing(workspaceId, machineId)
  )
  const [roam] = createAsyncResource(
    () =>
      standing.latest?.state === 'open' && {
        workspaceId: props.workspaceId,
        machineId: props.at.machineId,
      },
    ({ workspaceId, machineId }) => remoteRoam.connect(workspaceId, machineId)
  )
  const name = () => {
    const at = standing.latest
    return at && at.state !== 'unknown' ? at.name : 'That computer'
  }

  const asking = () => {
    const at = standing.latest
    return at?.state === 'asking' ? at : undefined
  }

  createEffect(
    () => {
      const state = standing.latest?.state
      return state === 'open' ? false : state === 'asking' ? ASKING_AGAIN_MS : AGAIN_MS
    },
    (wait) => {
      if (!wait) return
      return visibleInterval(() => {
        if (standing.loading) return
        refetch()
      }, wait)
    }
  )
  onSettled(() => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- reads this page's standing and refetch.
    const again = () => {
      if (
        document.visibilityState === 'visible' &&
        standing.latest?.state !== 'open' &&
        !standing.loading
      )
        refetch()
    }
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  })

  return (
    <RemotePage title="Agents" titleAction={() => setPicking(true)} layout="fill">
      <AgentPicker open={picking()} onClose={() => setPicking(false)} />
      <Switch>
        <Match when={roam.latest}>
          {(connection) => (
            <Show when={`${props.at.machineId}:${props.at.session}`} keyed>
              {(_chat) => (
                <KeptDrafts workspaceId={props.workspaceId} at={props.at}>
                  <Show
                    when={props.at.session !== NEW_ROAM_SESSION}
                    fallback={
                      <RoamNewSession
                        roam={connection()}
                        // Unsent words, and the chat they may already have gone to, belong to one machine.
                        workspaceId={`${props.workspaceId}:${props.at.machineId}`}
                        onMade={({ session }) =>
                          void navigate({
                            to: '/agents/$workspaceId/$channelId',
                            params: {
                              workspaceId: props.workspaceId,
                              channelId: roamChannelId({ machineId: props.at.machineId, session }),
                            },
                            replace: true,
                          })
                        }
                      />
                    }
                  >
                    <Session
                      roam={connection()}
                      session={props.at.session}
                      away={remoteRoam.away(props.workspaceId, props.at.machineId)}
                    />
                  </Show>
                </KeptDrafts>
              )}
            </Show>
          )}
        </Match>
        <Match when={standing.latest?.state === 'offline'}>
          <EmptyState
            announceAs="alert"
            icon={<MonitorOff aria-hidden="true" />}
            title={`${name()} is offline`}
            detail="This conversation is on that computer. It opens here when the computer is back."
            actionLabel="Try again"
            action={refetch}
          />
        </Match>
        <Match when={asking()}>
          {(at) => (
            <WaitingForApproval title={`Approve this device on ${at().name}`} code={at().code} />
          )}
        </Match>
        <Match when={standing.latest?.state === 'closed'}>
          <EmptyState
            announceAs="alert"
            icon={<MonitorOff aria-hidden="true" />}
            title="Can't open this conversation"
            detail={`Check in ADEA on ${name()} that Pi Roam is on and that this device may control the computer.`}
            actionLabel="Try again"
            action={refetch}
          />
        </Match>
        <Match when={standing.latest?.state === 'unknown'}>
          <EmptyState
            announceAs="alert"
            icon={<MonitorOff aria-hidden="true" />}
            title="Can't reach your computer"
            detail="Check your connection, and that this device is approved."
            actionLabel="Open approvals"
            action={() => void navigate({ to: '/approvals' })}
          />
        </Match>
        <Match when={standing.error || roam.error}>
          <EmptyState
            announceAs="alert"
            title="Can't load this conversation"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={refetch}
          />
        </Match>
        <Match when={true}>
          <LoadingBar label="Opening conversation" />
        </Match>
      </Switch>
    </RemotePage>
  )
}

/** The chat, once what was typed in it before is back. */
function KeptDrafts(props: { workspaceId: string; at: RoamSessionRef; children: JSX.Element }) {
  const { machineId, session } = untrack(() => props.at)
  const ready = useKeptRoamDrafts(
    { workspaceId: untrack(() => props.workspaceId), channelId: `${machineId}/${session}` },
    session === NEW_ROAM_SESSION
      ? `${untrack(() => props.workspaceId)}:${machineId}`
      : `${session}:`
  )
  return (
    <Show when={ready()} fallback={<LoadingBar label="Opening conversation" />}>
      {props.children}
    </Show>
  )
}

/** The session as its machine lists it now: a new name shows here, and one that is gone says so. */
function Session(props: { roam: RoamConnection<RemoteRoamOps>; session: string; away: boolean }) {
  const sessions = followRoamOp(
    () => props.roam,
    'sessions.list',
    () => ({})
  )
  const row = () => sessions.value()?.sessions.find(({ id }) => id === props.session)
  // Its answers are on screen, so they are read on every device.
  createEffect(
    () => (row()?.status === 'unread' ? row()?.answeredAt : undefined),
    (answeredAt) => {
      if (answeredAt === undefined) return
      // It stays unread when this fails, and the next answer marks both.
      props.roam
        .call('sessions.markRead', { session: props.session, answeredAt })
        .catch(() => undefined)
    }
  )
  return (
    <Switch fallback={<LoadingBar label="Opening conversation" />}>
      <Match when={row()}>
        {(shown) => (
          <RoamAgentView
            roam={props.roam}
            session={props.session}
            conversation={shown().main}
            title={shown().name}
            sessionRow={shown()}
            away={props.away}
          />
        )}
      </Match>
      <Match when={sessions.ended()}>
        <EmptyState
          announceAs="alert"
          icon={<MonitorOff aria-hidden="true" />}
          title="Can't open this conversation"
          detail="Check in ADEA on your computer that Pi Roam is on and that this device may control it."
          actionLabel="Try again"
          action={sessions.retry}
        />
      </Match>
      <Match when={sessions.value()}>
        <Gone />
      </Match>
    </Switch>
  )
}

/** Archived or deleted there, so Agents stops returning to it. */
function Gone() {
  const { forgetConversation } = useRemoteShell()
  const navigate = useNavigate()
  onSettled(forgetConversation)
  return (
    <EmptyState
      announceAs="alert"
      title="Conversation not found"
      detail="It may have been archived."
      actionLabel="All conversations"
      action={() => void navigate({ to: '/agents' })}
    />
  )
}

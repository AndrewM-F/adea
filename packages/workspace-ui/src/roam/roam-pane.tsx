/* The main pane while something of Roam is open: a session, or an item of a sidebar section. */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { ChatEmpty } from '@adea-ai/ui/components/composites/chat'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Dynamic } from '@solidjs/web'
import { createEffect, createMemo, Loading, Show, untrack } from 'solid-js'

import { RoamAgentView } from './agent-view'
import { ROAM_LIST_SECTIONS, type RoamListSection } from './areas'
import { RoamNewSession } from './new-session'
import type { RoamHost } from './session-host'

export function RoamPane(props: {
  host: RoamHost
  client: AgentHqApiClient
  workspaceId: string
  /** Leaves an item of a section. Left out, what was there before shows. */
  onBack?: () => void
  sections?: readonly RoamListSection[]
}) {
  const { opened, open, roam, sessions, needsYou } = untrack(() => props.host)
  const session = createMemo(() => {
    const now = opened()
    return now?.kind === 'session' ? now : undefined
  })
  const item = createMemo(() => {
    const now = opened()
    if (now?.kind !== 'section') return undefined
    const section = (props.sections ?? ROAM_LIST_SECTIONS).find(({ id }) => id === now.section)
    return section && { section, item: now.item }
  })
  const start = createMemo(() => {
    const now = opened()
    return now?.kind === 'new' ? now : undefined
  })
  const row = () => sessions.value()?.sessions.find(({ id }) => id === session()?.session)
  // Memos: an effect that reads them runs again for an equal value too, and the views would start
  // over with every activity in the workspace.
  const id = createMemo(() => session()?.session ?? '')
  const conversation = createMemo(() => session()?.conversation ?? row()?.main ?? '')
  // Read while it is on screen, up to the answer that is there. Also when it is not unread: Roam
  // calls a session unread only from where it was once read.
  const answeredAt = createMemo(() => row()?.answeredAt)
  createEffect(
    () => ({ roam: roam(), session: id(), answeredAt: answeredAt() }),
    ({ roam: connection, session: shown, answeredAt: upTo }) => {
      if (!connection || upTo === undefined) return
      const mark = () => {
        if (document.visibilityState !== 'visible') return
        document.removeEventListener('visibilitychange', mark)
        // Unread stays shown when this fails, and the next answer asks again.
        connection.call('sessions.markRead', { session: shown, answeredAt: upTo }).catch(() => {})
      }
      document.addEventListener('visibilitychange', mark)
      mark()
      return () => document.removeEventListener('visibilitychange', mark)
    }
  )
  return (
    <>
      <Show when={opened()?.kind === 'new' && roam()} keyed>
        {(connection) => (
          <RoamNewSession
            roam={connection}
            workspaceId={props.workspaceId}
            start={start()}
            onMade={(made) => open({ kind: 'session', session: made.session })}
          />
        )}
      </Show>
      <Show when={item()}>
        {(shown) => (
          <Loading fallback={<LoadingBar label="Opening the conversation" />}>
            <Dynamic
              component={shown().section.page}
              client={props.client}
              workspaceId={props.workspaceId}
              item={shown().item}
              onBack={() => (props.onBack ? props.onBack() : open(undefined))}
            />
          </Loading>
        )}
      </Show>
      <Show when={session()}>
        {(target) => (
          <Show
            when={row() && roam()}
            keyed
            fallback={
              <Show
                when={sessions.value()}
                fallback={<LoadingBar label="Opening the conversation" />}
              >
                <ChatEmpty
                  title="This conversation is not here"
                  description="It may be archived, deleted or in another workspace."
                />
              </Show>
            }
          >
            {(connection) => (
              <div class="@container/roam-view h-full min-h-0 min-w-0">
                <RoamAgentView
                  roam={connection}
                  session={id()}
                  conversation={conversation()}
                  title={row()?.name ?? ''}
                  needsYou={needsYou().has(id())}
                  entry={target().entry}
                  side={target().side}
                />
              </div>
            )}
          </Show>
        )}
      </Show>
    </>
  )
}

/* The main pane while something of Roam is open: a session, or an item of a sidebar section. */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { ChatEmpty } from '@adea-ai/ui/components/composites/chat'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Dynamic } from '@solidjs/web'
import { createMemo, Loading, Show, untrack } from 'solid-js'

import { RoamAgentView } from './agent-view'
import { ROAM_LIST_SECTIONS, type RoamListSection } from './areas'
import type { RoamHost } from './session-host'

export function RoamPane(props: {
  host: RoamHost
  client: AgentHqApiClient
  workspaceId: string
  sections?: readonly RoamListSection[]
}) {
  const { opened, open, roam, sessions } = untrack(() => props.host)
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
  const row = () => sessions.value()?.sessions.find(({ id }) => id === session()?.session)
  return (
    <>
      <Show when={item()}>
        {(shown) => (
          <Loading fallback={<LoadingBar label="Opening the conversation" />}>
            <Dynamic
              component={shown().section.page}
              client={props.client}
              workspaceId={props.workspaceId}
              item={shown().item}
              onBack={() => open(undefined)}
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
              <RoamAgentView
                roam={connection}
                session={target().session}
                conversation={target().conversation ?? row()?.main ?? ''}
                title={row()?.name ?? ''}
                entry={target().entry}
              />
            )}
          </Show>
        )}
      </Show>
    </>
  )
}

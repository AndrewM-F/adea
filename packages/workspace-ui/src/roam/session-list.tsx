/* The Roam sessions of a workspace, as a section of Agent view's sidebar. */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import {
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
  SidebarNavSection,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Dynamic } from '@solidjs/web'
import { createMemo, For, Loading, Show, untrack } from 'solid-js'

import { ROAM_LIST_SECTIONS, type RoamListSection } from './areas'
import type { RoamHost, RoamOpened } from './session-host'

const STATUS: Readonly<
  Record<Exclude<RoamSessionRow['status'], 'idle'>, Readonly<{ tone: StatusTone; label: string }>>
> = {
  failed: { tone: 'danger', label: 'Failed' },
  working: { tone: 'pending', label: 'Working' },
  unread: { tone: 'info', label: 'Unread' },
}

/** The newest first, by what last happened in each. */
export const byActivity = (sessions: readonly RoamSessionRow[]): RoamSessionRow[] =>
  sessions.toSorted((a, b) => Math.max(b.touchedAt, b.madeAt) - Math.max(a.touchedAt, a.madeAt))

export function RoamSessionList(props: {
  host: Pick<RoamHost, 'sessions' | 'opened'>
  client: AgentHqApiClient
  workspaceId: string
  onOpen: (opened: RoamOpened) => void
  sections?: readonly RoamListSection[]
}) {
  const { sessions, opened } = untrack(() => props.host)
  const rows = createMemo(() => byActivity(sessions.value()?.sessions ?? []))
  const session = () => {
    const now = opened()
    return now?.kind === 'session' ? now.session : undefined
  }
  const selectedIn = (section: string) => {
    const now = opened()
    return now?.kind === 'section' && now.section === section ? now.item.id : undefined
  }
  return (
    <>
      <SidebarNavSection label="Pi Roam" headingAs="h2" role="region" aria-label="Pi Roam">
        <Show when={sessions.ended()}>
          <SidebarNavItem as="button" type="button" onClick={() => sessions.retry()}>
            <SidebarNavLabel>Not connected. Try again</SidebarNavLabel>
          </SidebarNavItem>
        </Show>
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <SidebarNavRow>
              <SidebarNavItem
                as="button"
                type="button"
                data-conventional-nav-item=""
                active={session() === row().id}
                trailing={
                  <Show when={row().status !== 'idle' && STATUS[row().status as 'failed']}>
                    {(status) => <StatusChip compact tone={status().tone} label={status().label} />}
                  </Show>
                }
                onClick={() => props.onOpen({ kind: 'session', session: row().id })}
              >
                <SidebarNavLabel>{row().name}</SidebarNavLabel>
              </SidebarNavItem>
            </SidebarNavRow>
          )}
        </For>
      </SidebarNavSection>
      <For each={props.sections ?? ROAM_LIST_SECTIONS}>
        {(section) => (
          <SidebarNavSection
            label={section.title}
            headingAs="h2"
            role="region"
            aria-label={section.title}
          >
            <Loading fallback={null}>
              <Dynamic
                component={section.list}
                client={props.client}
                workspaceId={props.workspaceId}
                selected={selectedIn(section.id)}
                onOpen={(item) => props.onOpen({ kind: 'section', section: section.id, item })}
              />
            </Loading>
          </SidebarNavSection>
        )}
      </For>
    </>
  )
}

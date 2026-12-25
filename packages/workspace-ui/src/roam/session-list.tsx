/* The Roam sessions of a workspace, as a section of Agent view's sidebar. */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
  SidebarNavSection,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Dynamic } from '@solidjs/web'
import { Archive, Plus } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Loading, Show, untrack } from 'solid-js'

import { ROAM_LIST_SECTIONS, type RoamListSection } from './areas'
import { keepFocus } from './keep-place'
import type { RoamHost, RoamOpened } from './session-host'
import { RoamArchivedDialog, RoamSessionMenu } from './session-row-menu'
import { ROAM_NEEDS_YOU } from './session-words'

const STATUS: Readonly<
  Record<Exclude<RoamSessionRow['status'], 'idle'>, Readonly<{ tone: StatusTone; label: string }>>
> = {
  failed: { tone: 'danger', label: 'Failed' },
  working: { tone: 'pending', label: 'Working' },
  unread: { tone: 'info', label: 'Unread' },
}
const rowStatus = (status: RoamSessionRow['status'], needsYou: boolean) =>
  needsYou ? ROAM_NEEDS_YOU : status === 'idle' ? undefined : STATUS[status]

/** The newest first, by what last happened in each. */
export const byActivity = (sessions: readonly RoamSessionRow[]): RoamSessionRow[] =>
  sessions.toSorted((a, b) => Math.max(b.touchedAt, b.madeAt) - Math.max(a.touchedAt, a.madeAt))

export function RoamSessionList(props: {
  host: Pick<RoamHost, 'roam' | 'sessions' | 'needsYou' | 'opened'>
  client: AgentHqApiClient
  workspaceId: string
  onOpen: (opened: RoamOpened) => void
  /** Whether Agent view's own list has this conversation, so that no section lists it again. */
  listed?: (id: string) => boolean
  sections?: readonly RoamListSection[]
}) {
  const { roam, sessions, needsYou, opened } = untrack(() => props.host)
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set())
  const [archive, setArchive] = createSignal(false)
  // What this machine serves is not read from a signal, so a change of it asks again.
  const [served, setServed] = createSignal(0)
  createEffect(
    () => props.client,
    (client) => client.onLocalAgentChange(() => setServed((count) => count + 1))
  )
  const sections = createMemo(() => {
    served()
    const { client, workspaceId } = props
    return (props.sections ?? ROAM_LIST_SECTIONS).filter(
      ({ shown }) => shown?.({ client, workspaceId }) ?? true
    )
  })
  const rows = createMemo(() =>
    byActivity((sessions.value()?.sessions ?? []).filter(({ id }) => !hidden().has(id)))
  )
  const hide = (id: string, gone: boolean) => {
    // The open session leaves with its row.
    if (gone && session() === id) props.onOpen({ kind: 'new' })
    setHidden((now) => {
      const next = new Set(now)
      if (gone) next.add(id)
      else next.delete(id)
      return next
    })
  }
  // Once Roam left it out, it is not hidden here any more: a restored one shows again.
  createEffect(
    () => sessions.value()?.sessions,
    (all) => {
      if (!all) return
      setHidden((now) => {
        const kept = [...now].filter((id) => all.some((row) => row.id === id))
        return kept.length === now.size ? now : new Set(kept)
      })
    }
  )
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
      <SidebarNavSection
        ref={keepFocus}
        label="Pi Roam"
        headingAs="h2"
        role="region"
        aria-label="Pi Roam"
        actionVisibility="always"
        action={
          <>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Archived Pi Roam conversations"
              tooltip="Archived"
              onClick={() => setArchive(true)}
            >
              <Archive aria-hidden="true" />
            </ActionButton>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="New Pi Roam conversation"
              tooltip="New conversation"
              onClick={() => props.onOpen({ kind: 'new' })}
            >
              <Plus aria-hidden="true" />
            </ActionButton>
          </>
        }
      >
        <Show when={sessions.ended()}>
          <SidebarNavItem as="button" type="button" onClick={() => sessions.retry()}>
            <SidebarNavLabel>Not connected. Try again</SidebarNavLabel>
          </SidebarNavItem>
        </Show>
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <SidebarNavRow
              actions={
                <Show when={roam()}>
                  {(connection) => (
                    <RoamSessionMenu
                      roam={connection()}
                      session={row()}
                      onHidden={(gone) => hide(row().id, gone)}
                    />
                  )}
                </Show>
              }
            >
              <SidebarNavItem
                as="button"
                type="button"
                data-conventional-nav-item=""
                active={session() === row().id}
                trailing={
                  <Show when={rowStatus(row().status, needsYou().has(row().id))}>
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
      <Show when={archive() && roam()}>
        {(connection) => (
          <RoamArchivedDialog roam={connection()} onClose={() => setArchive(false)} />
        )}
      </Show>
      <For each={sections()}>
        {(section) => (
          <SidebarNavSection
            ref={keepFocus}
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
                listed={props.listed}
                onOpen={(item) => props.onOpen({ kind: 'section', section: section.id, item })}
              />
            </Loading>
          </SidebarNavSection>
        )}
      </For>
    </>
  )
}

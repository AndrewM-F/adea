// The conversations from before Roam, under the Roam sessions in Agent view's sidebar, read from this
// machine's own copy.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import {
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import { Input } from '@adea-ai/ui/components/ui/input'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'

import type { RoamListItem } from './areas'
import { createEarlierConversations, type EarlierConversationSummary } from './earlier-archive'

/** Past this many a list is quicker to search than to read. */
const SEARCH_FROM = 8
const PAGE = 20

export function EarlierConversationsList(props: {
  client: Pick<AgentHqApiClient, 'readLegacyArchive'>
  workspaceId: string
  selected: string | undefined
  /** A conversation the list above has is not listed twice. */
  listed?: (id: string) => boolean
  onOpen: (item: RoamListItem) => void
}) {
  const [listed, setListed] = createSignal<readonly EarlierConversationSummary[]>()
  const [failed, setFailed] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  const [search, setSearch] = createSignal('')
  const [shown, setShown] = createSignal(PAGE)

  createEffect(
    () => [props.client, props.workspaceId, attempt()] as const,
    ([client, workspaceId]) => {
      let current = true
      setListed(undefined)
      setFailed(false)
      setShown(PAGE)
      createEarlierConversations(client, workspaceId)
        .list()
        .then((read) => {
          if (current) setListed(read)
        })
        .catch(() => {
          if (current) setFailed(true)
        })
      return () => {
        current = false
      }
    }
  )

  const earlier = createMemo(() => listed()?.filter(({ id }) => !props.listed?.(id)))
  const found = createMemo(() => {
    const wanted = search().trim().toLocaleLowerCase()
    return (earlier() ?? []).filter(({ title }) => title.toLocaleLowerCase().includes(wanted))
  })

  return (
    <Show
      when={!failed()}
      fallback={
        <SidebarNavItem as="button" type="button" onClick={() => setAttempt((count) => count + 1)}>
          <SidebarNavLabel>Could not be read. Try again</SidebarNavLabel>
        </SidebarNavItem>
      }
    >
      <Show
        when={earlier()}
        fallback={<LoadingSkeleton label="Loading earlier conversations" count={2} />}
      >
        {(all) => (
          <>
            <Show when={all().length >= SEARCH_FROM}>
              <Input
                type="search"
                class="mb-1"
                aria-label="Search earlier conversations"
                placeholder="Search"
                value={search()}
                onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
                  setSearch(event.currentTarget.value)
                  setShown(PAGE)
                }}
              />
            </Show>
            <For each={found().slice(0, shown())} keyed={(row) => row.id}>
              {(row) => (
                <SidebarNavRow>
                  <SidebarNavItem
                    as="button"
                    type="button"
                    data-conventional-nav-item=""
                    active={props.selected === row().id}
                    onClick={() => props.onOpen({ id: row().id })}
                  >
                    <SidebarNavLabel>{row().title}</SidebarNavLabel>
                  </SidebarNavItem>
                </SidebarNavRow>
              )}
            </For>
            <Show when={found().length > shown()}>
              <SidebarNavItem
                as="button"
                type="button"
                onClick={() => setShown((count) => count + PAGE)}
              >
                <SidebarNavLabel>Show more</SidebarNavLabel>
              </SidebarNavItem>
            </Show>
            {/* Always there, so that a search which finds nothing says so. */}
            <div role="status" class="empty:sr-only">
              <Show when={found().length === 0}>
                <p class="px-2 py-1 text-xs text-muted-foreground">
                  {all().length === 0 ? 'None on this computer' : 'Nothing found'}
                </p>
              </Show>
            </div>
          </>
        )}
      </Show>
    </Show>
  )
}

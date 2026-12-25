// Roam as one more source of the workspace search. Roam keeps the index and decides what the
// person may see on every search, so nothing is cached or indexed here.
import type { WorkspaceSearchResult } from '@adea-ai/types'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMessageHit, RoamSearchOps, RoamSessionHit } from '@adea-ai/types/roam/search'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

/** Where a Roam result opens: a session, or one entry of a conversation in it. */
export type RoamSearchTarget = Readonly<{ session: string; conversation?: string; entry?: number }>
export type RoamSearchResult = Pick<
  WorkspaceSearchResult,
  'id' | 'label' | 'secondary' | 'workspaceId'
> &
  Readonly<{
    kind: 'roam-session' | 'roam-message'
    messageId?: undefined
    target: RoamSearchTarget
  }>

const RESULT_LIMIT = 20
const MIN_QUERY = 2
const NONE: readonly RoamSearchResult[] = []

const within = (path: RoamSessionHit['path']) => path.map(({ name }) => name).filter(Boolean)

const sessionResult = (hit: RoamSessionHit, workspaceId: string): RoamSearchResult => ({
  id: hit.session,
  kind: 'roam-session',
  label: hit.title,
  secondary: ['Session', ...within(hit.path)].join(' · '),
  target: { session: hit.session },
  workspaceId,
})

const messageResult = (hit: RoamMessageHit, workspaceId: string): RoamSearchResult => ({
  id: `${hit.session}/${hit.conversation}/${hit.entry}`,
  kind: 'roam-message',
  label: hit.snippet,
  secondary: `${hit.place.title || 'Untitled session'} · ${hit.role === 'user' ? 'Message' : 'Agent reply'}`,
  target: { session: hit.session, conversation: hit.conversation, entry: hit.entry },
  workspaceId,
})

/** Codes that say Roam has nothing for this person here, which is no failure to report. */
const SILENT = new Set(['off', 'cancelled', 'forbidden', 'not_found'])

type Search = Readonly<{
  roam: RoamConnection<RoamSearchOps> | undefined
  query: string
  workspaceId: string
}>
type Answer = Readonly<{
  search: Search
  results: readonly RoamSearchResult[]
  failed: boolean
}>

export function createRoamSearch(input: Accessor<Search>) {
  const search = createMemo(input)
  const [answer, setAnswer] = createSignal<Answer>()
  createEffect(search, (current) => {
    const { roam, query, workspaceId } = current
    if (!roam || query.length < MIN_QUERY) return
    const stopped = new AbortController()
    const { signal } = stopped
    const asked = { query, limit: RESULT_LIMIT }
    void Promise.allSettled([
      roam.call('search.sessions', asked, { signal }),
      roam.call('search.messages', asked, { signal }),
    ]).then(([sessions, messages]) => {
      if (signal.aborted) return
      setAnswer({
        search: current,
        results: [
          ...(sessions.status === 'fulfilled' ? sessions.value.hits : []).map((hit) =>
            sessionResult(hit, workspaceId)
          ),
          ...(messages.status === 'fulfilled' ? messages.value.hits : []).map((hit) =>
            messageResult(hit, workspaceId)
          ),
        ],
        failed: [sessions, messages].some(
          (part) =>
            part.status === 'rejected' &&
            !(part.reason instanceof RoamError && SILENT.has(part.reason.code))
        ),
      })
    })
    return () => stopped.abort()
  })
  // Only the answer to the search on screen counts: what an earlier one found may no longer be the
  // person's to see.
  const current = createMemo(() => {
    const given = answer()
    return given?.search === search() ? given : undefined
  })
  return {
    results: () => current()?.results ?? NONE,
    failed: () => current()?.failed ?? false,
    searching: () => {
      const { roam, query } = search()
      return roam !== undefined && query.length >= MIN_QUERY && !current()
    },
  }
}

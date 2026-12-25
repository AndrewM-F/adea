import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'
import { createEffect, createSignal, For, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { RoamTranscriptRequest } from './request-card'

const PAGE = 100

/** The requests a session's agents wait on, and the last one settled here, below its transcript. */
export function RoamSessionRequests(props: {
  roam: RoamConnection<RoamInboxOps>
  session: string
  now?: number
}) {
  const [shown, setShown] = createSignal<readonly string[]>([])
  createEffect(
    () => [props.roam, props.session] as const,
    ([roam, session]) => {
      let latest = 0
      let settled: string | undefined
      let waiting: readonly string[] = []
      setShown([])
      const read = async () => {
        const mine = ++latest
        const rows: RoamRequest[] = []
        let after: string | undefined
        try {
          do {
            const page = await roam.call('inbox.list', {
              section: 'waiting',
              limit: PAGE,
              ...(after ? { after } : {}),
            })
            if (mine !== latest) return
            rows.push(...page.rows)
            after = page.next
          } while (after)
        } catch {
          // The notifications list the same requests and say when they cannot be read.
          return
        }
        const next = rows
          .filter(({ from }) => from?.session === session)
          .toSorted((a, b) => a.raisedAt - b.raisedAt)
          .map(({ request }) => request)
        settled = waiting.findLast((request) => !next.includes(request)) ?? settled
        waiting = next
        setShown(settled ? [settled, ...next] : next)
      }
      const stop = roam.watch('inbox.watch', {}, { onEvent: () => void read() })
      return () => {
        latest += 1
        stop()
      }
    }
  )
  return (
    <Show when={shown().length > 0}>
      <section
        ref={keepFocus}
        aria-label="Requests in this conversation"
        class="mx-auto flex max-h-1/2 w-full max-w-3xl shrink-0 flex-col gap-2 overflow-y-auto px-4 py-2"
      >
        <For each={shown()}>
          {(request) => (
            <RoamTranscriptRequest roam={props.roam} request={request} now={props.now} />
          )}
        </For>
      </section>
    </Show>
  )
}

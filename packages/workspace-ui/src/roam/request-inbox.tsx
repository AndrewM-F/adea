import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamInboxOps,
  RoamRequest,
  RoamRequestSection,
  RoamRequestSource,
} from '@adea-ai/types/roam/inbox'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ItemEmpty } from '@adea-ai/ui/components/ui/item'
import { createEffect, createSignal, For, Show, untrack } from 'solid-js'

import { keepFocus } from './keep-place'
import { keyedRows } from '../keyed-rows'
import { RoamRequestCard } from './request-card'
import { requestFailure } from './request-model'

const PAGE = 30
const SECTIONS = [
  { value: 'waiting', label: 'Waiting' },
  { value: 'history', label: 'History' },
] as const

type Loaded = Readonly<{ rows: readonly RoamRequest[]; next?: string }>

/** A settled request leaves the list, so a double click's second press lands on the next one. */
function ignoreRepeatedPresses(list: HTMLElement) {
  list.addEventListener(
    'click',
    (event) => {
      if (event.detail > 1 && event.target instanceof Element && event.target.closest('button'))
        event.stopPropagation()
    },
    { capture: true }
  )
}

/**
 * The row a request was settled from is about to go, and its focus with it. The row beside it takes
 * the focus, not a button in it: a key held down must not settle that request too.
 */
function rowFocus() {
  let list: HTMLElement | null = null
  /** By row: several answers can be on their way at once. */
  const besides = new WeakMap<Element, Element | null>()
  return {
    /** Notes the neighbour of the row being pressed, while both are still in the list. */
    note(element: HTMLElement) {
      list = element
      element.addEventListener(
        'click',
        (event) => {
          const row = event.target instanceof Element ? event.target.closest('li') : null
          if (row) besides.set(row, row.nextElementSibling ?? row.previousElementSibling)
        },
        { capture: true }
      )
    },
    move(row: HTMLElement) {
      const beside = besides.get(row)
      const active = document.activeElement
      // The person may have gone elsewhere while the answer was on its way.
      const stayed =
        !active || active === document.body || row.contains(active) || active.contains(list)
      if (stayed && beside instanceof HTMLElement && beside.isConnected)
        beside.focus({ preventScroll: true })
    },
  }
}

/** Every request in this workspace the person can see: what waits, and how the rest ended. */
export function RoamRequestInbox(props: {
  roam: RoamConnection<RoamInboxOps>
  now?: number
  onOpen?(from: RoamRequestSource): void
}) {
  const focus = rowFocus()
  const [section, setSection] = createSignal<RoamRequestSection>('waiting')
  const [loaded, setLoaded] = createSignal<Loaded>()
  const [loadingMore, setLoadingMore] = createSignal(false)
  const [failed, setFailed] = createSignal<string>()
  createNoticeToast(failed, { key: 'roam-inbox-failed' })
  const rows = keyedRows(
    () => loaded()?.rows ?? [],
    (row) => row.request,
    (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
  )
  let latest = 0
  const read = async (roam: RoamConnection<RoamInboxOps>, list: RoamRequestSection) => {
    const mine = ++latest
    setLoadingMore(false)
    try {
      // As far as the person had read: a row that goes takes the answer being written with it.
      const held = untrack(loaded)?.rows.length ?? 0
      const found: RoamRequest[] = []
      let next: string | undefined
      do {
        const page = await roam.call('inbox.list', {
          section: list,
          limit: PAGE,
          ...(next ? { after: next } : {}),
        })
        if (mine !== latest) return
        found.push(...page.rows)
        next = page.next
      } while (next && found.length < held)
      setFailed(undefined)
      setLoaded({ rows: found, next })
    } catch (error) {
      if (mine === latest) setFailed(requestFailure(error, 'read'))
    }
  }
  createEffect(
    () => [props.roam, section()] as const,
    ([roam, list]) => {
      setLoaded(undefined)
      setFailed(undefined)
      const again = () => void read(roam, list)
      const stop = roam.watch('inbox.watch', {}, { onEvent: again, onEnd: again })
      return () => {
        latest += 1
        stop()
      }
    }
  )
  const more = async (after: string) => {
    if (loadingMore()) return
    const mine = latest
    setLoadingMore(true)
    setFailed(undefined)
    try {
      const page = await props.roam.call('inbox.list', { section: section(), limit: PAGE, after })
      if (mine !== latest) return
      const known = new Set(loaded()?.rows.map((row) => row.request))
      setLoaded({
        rows: [...(loaded()?.rows ?? []), ...page.rows.filter((row) => !known.has(row.request))],
        next: page.next,
      })
    } catch (error) {
      if (mine === latest) setFailed(requestFailure(error, 'read'))
    } finally {
      if (mine === latest) setLoadingMore(false)
    }
  }
  return (
    <section ref={keepFocus} aria-label="Requests from agents" class="flex min-w-0 flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h3 class="truncate text-sm font-medium">Requests from agents</h3>
        <ChoiceGroup
          aria-label="Which requests"
          size="xs"
          value={section()}
          options={SECTIONS}
          onChange={setSection}
        />
      </div>
      <Show
        when={loaded()}
        fallback={
          <Show
            when={failed()}
            fallback={<LoadingSkeleton label="Loading requests" shape="cards" count={2} />}
          >
            <Button
              size="sm"
              variant="outline"
              class="self-center"
              onClick={() => {
                // Cleared first, so failing again says so again.
                setFailed(undefined)
                void read(props.roam, section())
              }}
            >
              Try again
            </Button>
          </Show>
        }
      >
        <Show
          when={rows().length > 0}
          fallback={
            <ItemEmpty>
              {section() === 'waiting' ? 'No request waits for you' : 'No earlier requests'}
            </ItemEmpty>
          }
        >
          <ul
            ref={(list) => {
              ignoreRepeatedPresses(list)
              focus.note(list)
            }}
            class="flex flex-col gap-2"
          >
            <For each={rows()}>
              {(row) => {
                let entry!: HTMLLIElement
                return (
                  <li ref={(element) => (entry = element)} tabindex={-1}>
                    <RoamRequestCard
                      roam={props.roam}
                      request={row.item()}
                      now={props.now}
                      onOpen={props.onOpen}
                      onSettled={() => {
                        focus.move(entry)
                        void read(props.roam, section())
                      }}
                    />
                  </li>
                )
              }}
            </For>
          </ul>
        </Show>
        <Show when={loaded()?.next}>
          {(next) => (
            <Button
              size="sm"
              variant="ghost"
              class="self-center"
              disabled={loadingMore()}
              onClick={() => void more(next())}
            >
              Show more
            </Button>
          )}
        </Show>
      </Show>
    </section>
  )
}

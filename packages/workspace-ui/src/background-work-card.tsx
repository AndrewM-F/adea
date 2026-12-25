/*
 * The "Background work" card (adea#442; canvas ChM6Pause and the top of ChM6Automations): one
 * agent's unattended starts, on or paused, read from the agent host each time it shows and while
 * it stays open. Pause first lists what stops and what keeps going, then applies against the
 * revision shown; Resume applies at once. Each change ends in a toast. A host that cannot be
 * reached reads as waiting on it, and anything else unreadable as unknown, never as the last
 * answer. Self-contained so the Automations panel mounts it in its header slot.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { CircleHelp, Pause, Play, Unplug } from '@lucide/solid'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { For, Match, Show, Switch, createMemo, createSignal, onSettled } from 'solid-js'

import {
  BACKGROUND_TOASTS,
  backgroundErrorCode,
  backgroundWorkCopy,
  backgroundWorkErrorMessage,
  backgroundWorkScope,
  backgroundWorkStatus,
  type BackgroundWorkAgent,
  type BackgroundWorkHold,
  type BackgroundWorkSources,
} from './background-work-model'
import { focusDropped } from './keep-focus'
import type { AutomationsService } from './platform'

/** How often an open card reads the hold again, so another device's change shows up. */
const REFRESH_MS = 30_000
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

export function BackgroundWorkCard(props: {
  service: AutomationsService | undefined
  workspaceId: string
  agent: BackgroundWorkAgent
  /** What a pause would hold, for the confirm's list. */
  sources?: BackgroundWorkSources
  /** The next unattended start, in words ("Check-ins at 12:00 PM"). */
  next?: string
  /** The hold after each read or change (undefined while unknown), e.g. for a paused tab mark. */
  onHold?: (hold: BackgroundWorkHold | undefined) => void
}) {
  let card: HTMLElement | undefined
  const agentRef = () => ({ id: props.agent.id, lead: props.agent.isWorkspaceLead === true })
  const [read, setRead] = createSignal<{ hold?: BackgroundWorkHold; error?: string }>()
  const [confirming, setConfirming] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const status = createMemo(() => backgroundWorkStatus(read()))
  const copy = createMemo(() =>
    backgroundWorkCopy(status(), { ...(props.next ? { next: props.next } : {}), since: time })
  )
  const scope = createMemo(() =>
    backgroundWorkScope(props.agent, props.sources ?? { automationsOn: 0, eventStarts: 0 })
  )
  const hold = () => {
    const current = status()
    return 'hold' in current ? current.hold : undefined
  }

  const show = (next: { hold?: BackgroundWorkHold; error?: string }) => {
    setRead(next)
    props.onHold?.(next.hold)
  }

  const refresh = async () => {
    const service = props.service
    if (!service?.background) return show({ error: 'automations_unsupported' })
    try {
      show({ hold: await service.background(props.workspaceId, agentRef()) })
    } catch (error) {
      // Unreadable now: unknown, not the last answer.
      show({ error: backgroundErrorCode(error) })
    }
  }

  onSettled(() => {
    void refresh()
    return visibleInterval(refresh, REFRESH_MS)
  })

  const change = async (state: 'running' | 'paused') => {
    const service = props.service
    const current = hold()
    if (!service?.setBackground || !current || busy()) return
    const fromKeyboard = document.activeElement?.matches(':focus-visible') === true
    setBusy(true)
    try {
      const next = await service.setBackground(
        props.workspaceId,
        agentRef(),
        state,
        current.revision
      )
      setConfirming(false)
      show({ hold: next })
      if (state === 'paused') {
        const toast = BACKGROUND_TOASTS.paused(props.agent.name)
        notify('info', toast.title, {
          key: 'background-work',
          description: toast.description,
          action: () => (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void change('running')}
            >
              Resume
            </Button>
          ),
        })
      } else notify('success', BACKGROUND_TOASTS.resumed.title, { key: 'background-work' })
    } catch (error) {
      setConfirming(false)
      notify('error', backgroundWorkErrorMessage(error), { key: 'background-work' })
      await refresh()
    } finally {
      setBusy(false)
      // Pause and Resume take each other's place, and the one pressed goes: the other takes the focus.
      if (fromKeyboard)
        requestAnimationFrame(() => {
          if (focusDropped()) card?.querySelector('button')?.focus()
        })
    }
  }

  return (
    <section
      ref={(element) => {
        card = element
      }}
      aria-label="Background work"
      data-state={status().kind}
      class="flex min-w-0 flex-wrap items-center justify-end gap-3 rounded-lg border p-3"
    >
      <Switch>
        <Match when={status().kind === 'loading'}>
          <LoadingSkeleton label="Loading background work" count={1} class="flex-1" />
        </Match>
        <Match when={status().kind !== 'loading'}>
          <span aria-hidden="true" class="text-muted-foreground flex shrink-0">
            <Switch>
              <Match when={status().kind === 'on'}>
                <Play size={16} class="text-success" />
              </Match>
              <Match when={status().kind === 'paused' || status().kind === 'finishing'}>
                <Pause size={16} class="text-warning" />
              </Match>
              <Match when={status().kind === 'waiting_on_host'}>
                <Unplug size={16} />
              </Match>
              <Match when={status().kind === 'unknown'}>
                <CircleHelp size={16} />
              </Match>
            </Switch>
          </span>
          <span class="flex min-w-0 flex-1 basis-40 flex-col">
            <span class="truncate text-sm font-medium">{copy().title}</span>
            {/* The detail may take a second line in a narrow sidebar; the title stays on one. */}
            <span
              class="text-muted-foreground line-clamp-2 text-xs break-words"
              data-background-work-detail=""
            >
              {copy().detail}
            </span>
          </span>
          <Switch>
            <Match when={status().kind === 'on'}>
              <Popover open={confirming()} onOpenChange={setConfirming} placement="bottom-end">
                <PopoverTrigger
                  as={Button}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!props.service?.setBackground}
                  aria-disabled={busy() ? 'true' : undefined}
                >
                  <Pause aria-hidden="true" />
                  Pause
                </PopoverTrigger>
                <PopoverContent hideArrow aria-label="Pause background work" class="w-78">
                  <div class="flex flex-col gap-2.5 p-2">
                    <p class="truncate text-sm font-medium">
                      Pause {props.agent.name}’s background work?
                    </p>
                    <ScopeList title="Stops" items={scope().stops} />
                    <ScopeList title="Keeps going" items={scope().keepsGoing} muted />
                    <div class="flex justify-end gap-2">
                      <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        aria-disabled={busy() ? 'true' : undefined}
                        aria-busy={busy() ? 'true' : 'false'}
                        onClick={() => void change('paused')}
                      >
                        <Show when={busy()} fallback={<Pause aria-hidden="true" />}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Pause
                      </Button>
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </Match>
            <Match when={status().kind === 'paused' || status().kind === 'finishing'}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!props.service?.setBackground}
                aria-disabled={busy() ? 'true' : undefined}
                aria-busy={busy() ? 'true' : 'false'}
                onClick={() => void change('running')}
              >
                <Show when={busy()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Resume
              </Button>
            </Match>
            <Match when={status().kind === 'unknown' || status().kind === 'waiting_on_host'}>
              <Button type="button" variant="ghost" size="sm" onClick={() => void refresh()}>
                Check again
              </Button>
            </Match>
          </Switch>
        </Match>
      </Switch>
    </section>
  )
}

function ScopeList(props: { title: string; items: readonly string[]; muted?: boolean }) {
  return (
    <Show when={props.items.length > 0}>
      <div class="flex flex-col gap-1">
        <span class="text-muted-foreground text-2xs font-semibold">{props.title}</span>
        <ul
          class={
            props.muted ? 'text-muted-foreground list-disc pl-4 text-sm' : 'list-disc pl-4 text-sm'
          }
        >
          <For each={props.items}>{(item) => <li>{item}</li>}</For>
        </ul>
      </div>
    </Show>
  )
}

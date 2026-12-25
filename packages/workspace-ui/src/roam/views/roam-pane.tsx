// What one Roam pane shows: the view its address leads to now, or why there is none. The address
// is watched for as long as the pane has it, so a role taken back or a deletion clears the pane.
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamAddress, RoamLocation, RoamThing, RoamViewOps } from '@adea-ai/types/roam/views'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@adea-ai/ui/components/ui/command'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import type { JSX } from '@solidjs/web'
import {
  createEffect,
  createSignal,
  For,
  Match,
  Show,
  Switch,
  untrack,
  type Accessor,
} from 'solid-js'

export type ReadyLocation = Extract<RoamLocation, { kind: 'ready' }>
/** Draws a view, or returns undefined for a kind this app has no view for. */
export type RenderRoamView = (
  view: Accessor<Readonly<{ address: RoamAddress; location: ReadyLocation }>>,
  /** Back leaves the view for the list of them, in the same pane. */
  pane: Readonly<{ onBack: () => void }>
) => JSX.Element | undefined

type Watched<Value> =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'value'; value: Value }>
  | Readonly<{ kind: 'lost' }>
const LOADING = { kind: 'loading' } as const

/** Follows one watch, and starts it again when `source` changes or `retry` is called. */
function createWatched<Value>(
  source: (handlers: {
    onEvent: (value: Value) => void
    onEnd: (error?: RoamError) => void
  }) => (() => void) | undefined
) {
  const [state, setState] = createSignal<Watched<Value>>(LOADING)
  const [attempt, setAttempt] = createSignal(0)
  return {
    state,
    retry: () => setAttempt((count) => count + 1),
    follow: (key: () => unknown) =>
      createEffect(
        () => [attempt(), key()] as const,
        () => {
          setState(LOADING)
          return untrack(() =>
            source({
              onEvent: (value) => setState({ kind: 'value', value }),
              onEnd: () => setState({ kind: 'lost' }),
            })
          )
        }
      ),
  }
}

const PaneSkeleton = () => (
  <div class="flex flex-col gap-3 p-4" role="status" aria-label="Loading the view">
    <Skeleton class="h-5 w-1/3" />
    <Skeleton class="h-4 w-full" />
    <Skeleton class="h-4 w-2/3" />
  </div>
)

const Lost = (props: { onRetry: () => void }) => (
  <EmptyState
    class="h-full"
    headingLevel={2}
    title="The view stopped updating"
    detail="The connection to this computer’s sessions was lost."
    action={props.onRetry}
  />
)

/** The name a location goes by in a pane's header. */
export const locationName = (location: ReadyLocation) =>
  location.thing?.name || location.path.at(-1)?.name || 'Untitled'

export function RoamPaneView(props: {
  roam: RoamConnection<RoamViewOps>
  address: RoamAddress
  render: RenderRoamView
  onName: (name: string | undefined) => void
  onBack: () => void
  onClose: () => void
}) {
  // Keyed by the address's parts: a layout change that keeps the address keeps the watch.
  const key = () => `${props.address.workspace}/${props.address.thing ?? ''}`
  const watched = createWatched<RoamLocation>(({ onEvent, onEnd }) =>
    props.roam.watch('views.locate', props.address, {
      onEvent: (location) => {
        props.onName(location.kind === 'ready' ? locationName(location) : undefined)
        onEvent(location)
      },
      onEnd,
    })
  )
  watched.follow(key)
  const ready = () => {
    const state = watched.state()
    return state.kind === 'value' && state.value.kind === 'ready' ? state.value : undefined
  }
  return (
    <Switch fallback={<PaneSkeleton />}>
      <Match when={ready()}>
        {(location) => (
          <Show
            when={location().thing?.openable !== false}
            fallback={
              <EmptyState
                class="h-full"
                headingLevel={2}
                title="Not available right now"
                detail="The app that shows this is turned off or was removed."
              />
            }
          >
            {props.render(() => ({ address: props.address, location: location() }), {
              onBack: () => props.onBack(),
            }) ?? (
              <EmptyState
                class="h-full"
                headingLevel={2}
                title="No view for this yet"
                detail="ADEA cannot show this kind of item."
              />
            )}
          </Show>
        )}
      </Match>
      <Match when={watched.state().kind === 'value'}>
        <EmptyState
          class="h-full"
          headingLevel={2}
          title="Not available"
          detail="It was deleted, or you no longer have access."
          action={() => props.onClose()}
          actionLabel="Close pane"
        />
      </Match>
      <Match when={watched.state().kind === 'lost'}>
        <Lost onRetry={watched.retry} />
      </Match>
    </Switch>
  )
}

/** An empty pane: everything the person may open in this workspace, by name. */
export function RoamViewPicker(props: {
  roam: RoamConnection<RoamViewOps>
  workspace: string
  canShow?: ((kind: string) => boolean) | undefined
  onPick: (address: RoamAddress) => void
}) {
  const watched = createWatched<readonly RoamThing[]>((handlers) =>
    props.roam.watch('views.things', { workspace: props.workspace }, handlers)
  )
  watched.follow(() => props.workspace)
  const things = () => {
    const state = watched.state()
    return state.kind === 'value'
      ? state.value.filter(({ openable, kind }) => openable && props.canShow?.(kind) !== false)
      : undefined
  }
  return (
    <Switch fallback={<PaneSkeleton />}>
      <Match when={things()?.length === 0}>
        <EmptyState
          class="h-full"
          headingLevel={2}
          title="Nothing to open yet"
          detail="Documents, canvases and apps made here can be opened in this pane."
        />
      </Match>
      <Match when={things()}>
        {(rows) => (
          <Command class="h-full" label="Open a view">
            <CommandInput placeholder="Find a view" />
            <CommandList class="max-h-none" aria-label="Views">
              <CommandEmpty>No view matches.</CommandEmpty>
              <For each={rows()}>
                {(row) => (
                  <CommandItem
                    value={row.thing}
                    keywords={[row.name]}
                    onSelect={() => props.onPick({ workspace: props.workspace, thing: row.thing })}
                  >
                    <span class="min-w-0 truncate" title={row.name || undefined}>
                      {row.name || 'Untitled'}
                    </span>
                  </CommandItem>
                )}
              </For>
            </CommandList>
          </Command>
        )}
      </Match>
      <Match when={watched.state().kind === 'lost'}>
        <Lost onRetry={watched.retry} />
      </Match>
    </Switch>
  )
}

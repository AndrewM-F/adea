import { createSignal, flush, For, onCleanup, Show } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import {
  ChevronDown,
  ChevronUp,
  GripVertical,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
} from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'

import {
  addWidget,
  DEFAULT_REMOTE_HOME_LAYOUT,
  hiddenWidgets,
  moveWidgetTo,
  remoteWidget,
  removeWidget,
  resizeWidget,
  stepWidget,
  type RemoteHomeLayout,
  type RemoteWidgetId,
} from '../../../lib/remote-home-layout'
import { WIDGET_ICON } from './home-widgets'

/** How close to the window's edge a held widget scrolls the page, and by how much. */
const EDGE_PX = 96
const SCROLL_PX = 12

/** Home's grid: two columns on a phone, one where the text is too large for two, four in a wide window. */
export const HOME_GRID = 'grid gap-3 @3xs:grid-cols-2 md:@xl:grid-cols-4'
/** A full-width card in it. */
export const HOME_FULL = '@3xs:col-span-2'

const title = (id: RemoteWidgetId) => remoteWidget(id).title

/**
 * Customize Home: hold a widget's grip to move it, or use its arrows; hide it, change its width, or
 * add one back. Every change is kept at once.
 */
export function HomeCustomize(props: {
  layout: RemoteHomeLayout
  onChange: (layout: RemoteHomeLayout) => void
}) {
  const [adding, setAdding] = createSignal(false)
  const [said, setSaid] = createSignal('')
  const [held, setHeld] = createSignal<RemoteWidgetId>()
  const [over, setOver] = createSignal<RemoteWidgetId>()
  const cards = new Map<RemoteWidgetId, HTMLElement>()
  let holding: AbortController | undefined
  onCleanup(() => holding?.abort())

  const place = (id: RemoteWidgetId) => props.layout.findIndex((placed) => placed.id === id) + 1
  /** Applies a move and says where the widget ended up. */
  const moved = (id: RemoteWidgetId, layout: RemoteHomeLayout) => {
    if (layout === props.layout) return
    props.onChange(layout)
    flush()
    setSaid(`${title(id)}, ${place(id)} of ${props.layout.length}`)
  }
  const step = (id: RemoteWidgetId, by: -1 | 1, button: HTMLElement) => {
    moved(id, stepWidget(props.layout, id, by))
    // Moving the card in the page can drop focus; the same arrow keeps it for the next press.
    button.focus()
  }

  function hold(event: PointerEvent, id: RemoteWidgetId) {
    const card = cards.get(id)
    if (event.button !== 0 || !card) return
    event.preventDefault()
    holding?.abort()
    const grab = new AbortController()
    holding = grab
    const from = { x: event.clientX, y: event.clientY, scroll: window.scrollY }
    const { pointerId } = event
    setHeld(id)
    flush()
    const drop = (commit: boolean) => {
      grab.abort()
      card.style.removeProperty('translate')
      const target = over()
      setHeld(undefined)
      setOver(undefined)
      if (commit && target) moved(id, moveWidgetTo(props.layout, id, target))
      flush()
    }
    const options = { signal: grab.signal }
    window.addEventListener(
      'pointermove',
      (move) => {
        if (move.pointerId !== pointerId) return
        if (move.clientY < EDGE_PX) window.scrollBy(0, -SCROLL_PX)
        else if (move.clientY > window.innerHeight - EDGE_PX) window.scrollBy(0, SCROLL_PX)
        const dy = move.clientY - from.y + window.scrollY - from.scroll
        card.style.translate = `${move.clientX - from.x}px ${dy}px`
        // The held card lets the pointer through, so this is the card underneath.
        const target = document
          .elementFromPoint(move.clientX, move.clientY)
          ?.closest<HTMLElement>('[data-home-widget]')?.dataset.homeWidget
        setOver(props.layout.find((placed) => placed.id === target)?.id)
        flush()
      },
      options
    )
    window.addEventListener(
      'pointerup',
      (up) => {
        if (up.pointerId === pointerId) drop(true)
      },
      options
    )
    window.addEventListener('pointercancel', () => drop(false), options)
    window.addEventListener(
      'keydown',
      (key) => {
        if (key.key === 'Escape') drop(false)
      },
      options
    )
  }

  return (
    <div class="flex flex-col gap-3">
      <p class="text-muted-foreground text-sm">
        Hold the grip to move a widget. This layout stays on this device.
      </p>
      <p class="visually-hidden" role="status">
        {said()}
      </p>
      <ul aria-label="Widgets on Home" class={HOME_GRID}>
        <For each={props.layout} keyed={(placed) => placed.id}>
          {(placed) => {
            // A card stands for one widget for as long as it is on the page.
            const id = placed().id
            let card: HTMLElement | undefined
            onCleanup(() => {
              if (card && cards.get(id) === card) cards.delete(id)
            })
            return (
              <li
                data-home-widget={id}
                ref={(element) => {
                  card = element
                  cards.set(id, element)
                }}
                class={cn(
                  'border-border bg-card relative flex min-w-0 flex-col gap-2 rounded-xl border p-3',
                  {
                    [HOME_FULL]: placed().size === 'full',
                    'pointer-events-none z-10 shadow-lg': held() === id,
                    'ring-primary ring-2': over() === id && held() !== id,
                  }
                )}
              >
                <div class="flex min-w-0 items-center gap-1.5">
                  <Dynamic
                    component={WIDGET_ICON[id]}
                    class="text-muted-foreground size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span class="min-w-0 flex-1 truncate text-sm font-medium">{title(id)}</span>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    touchTarget="comfortable"
                    aria-label={`Reorder ${title(id)}`}
                    tooltip="Reorder"
                    aria-description="Drag, or press the up and down arrow keys to move."
                    class="shrink-0 cursor-grab touch-none"
                    data-home-grip=""
                    onPointerDown={(event) => hold(event, id)}
                    onKeyDown={(event) => {
                      const by = { ArrowUp: -1, ArrowDown: 1 }[event.key] as -1 | 1 | undefined
                      if (!by) return
                      event.preventDefault()
                      step(id, by, event.currentTarget)
                    }}
                  >
                    <GripVertical aria-hidden="true" />
                  </ActionButton>
                </div>
                <div class="flex flex-wrap items-center justify-between">
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    touchTarget="comfortable"
                    aria-label={`Move ${title(id)} earlier`}
                    tooltip="Move earlier"
                    disabled={place(id) === 1}
                    onClick={(event) => step(id, -1, event.currentTarget)}
                  >
                    <ChevronUp aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    touchTarget="comfortable"
                    aria-label={`Move ${title(id)} later`}
                    tooltip="Move later"
                    disabled={place(id) === props.layout.length}
                    onClick={(event) => step(id, 1, event.currentTarget)}
                  >
                    <ChevronDown aria-hidden="true" />
                  </ActionButton>
                  <Show when={remoteWidget(id).sizes.length > 1}>
                    <ActionButton
                      variant="ghost"
                      size="icon-sm"
                      touchTarget="comfortable"
                      aria-label={`Make ${title(id)} ${placed().size === 'full' ? 'narrower' : 'wider'}`}
                      tooltip={placed().size === 'full' ? 'Narrower' : 'Wider'}
                      onClick={() => props.onChange(resizeWidget(props.layout, id))}
                    >
                      <Dynamic
                        component={placed().size === 'full' ? Minimize2 : Maximize2}
                        aria-hidden="true"
                      />
                    </ActionButton>
                  </Show>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    touchTarget="comfortable"
                    aria-label={`Remove ${title(id)}`}
                    tooltip="Remove"
                    onClick={() => {
                      props.onChange(removeWidget(props.layout, id))
                      setSaid(`${title(id)} removed`)
                    }}
                  >
                    <Minus aria-hidden="true" />
                  </ActionButton>
                </div>
              </li>
            )
          }}
        </For>
      </ul>
      <Button
        variant="outline"
        size="lg"
        touchTarget="comfortable"
        disabled={hiddenWidgets(props.layout).length === 0}
        onClick={() => setAdding(true)}
      >
        <Plus aria-hidden="true" />
        Add widget
      </Button>
      <Button
        variant="ghost"
        size="md"
        touchTarget="comfortable"
        onClick={() => {
          props.onChange(DEFAULT_REMOTE_HOME_LAYOUT)
          setSaid('Home is back to its first layout')
        }}
      >
        Reset layout
      </Button>
      <Sheet open={adding()} onOpenChange={setAdding}>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle>Add a widget</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <ul aria-label="Widgets to add" class="flex flex-col pb-safe">
              <For
                each={hiddenWidgets(props.layout)}
                fallback={
                  <li class="text-muted-foreground py-6 text-center text-sm">
                    Every widget is on Home
                  </li>
                }
              >
                {(widget) => (
                  <li class="flex min-h-14 items-center gap-3">
                    <Dynamic
                      component={WIDGET_ICON[widget.id]}
                      class="text-muted-foreground size-5 shrink-0"
                      aria-hidden="true"
                    />
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span class="truncate text-sm font-medium">{widget.title}</span>
                      <span class="text-muted-foreground truncate text-xs">{widget.about}</span>
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      touchTarget="comfortable"
                      aria-label={`Add ${widget.title}`}
                      onClick={() => {
                        props.onChange(addWidget(props.layout, widget.id))
                        setSaid(`${widget.title} added`)
                      }}
                    >
                      Add
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </div>
  )
}

// The transcript's message history rail (T3 Code's timeline minimap, `TimelineMinimap.tsx`): a slim
// column at the thread's left edge with one short line per thing the person said, and per
// checkpoint. Pointing at a line shows the start of that message; pressing it scrolls the thread to
// the message; the line of the message being read stands out as the thread scrolls.
//
// It is a list of real buttons in one `nav` landmark, so it works from the keyboard: Tab reaches
// the line of the message in view, the arrow keys, Home and End move between lines, and Enter or
// Space jumps. The rail draws nothing for fewer than two lines, and the thread reserves its gutter
// only while the rail is drawn (`CHAT_HISTORY_RAIL_GUTTER`), so it never covers the text.
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LazyTooltip } from '@adea-ai/ui/components/ui/tooltip'
import { cn } from '@adea-ai/app-ui/lib/utils'

export type ChatHistoryRailItem = Readonly<{
  /** Stable for the item's lifetime (the turn's key, or the checkpoint entry's id). */
  key: string
  kind: 'message' | 'checkpoint'
  /** The element the line jumps to: `[data-anchor-id]` for a message, `[data-entry-id]` otherwise. */
  target: Readonly<{ attribute: 'data-anchor-id' | 'data-entry-id'; value: string }>
  /** What the person wrote, or the checkpoint's name. */
  text: string
  /** The reply's prose, for the preview's second part. */
  reply?: string
  /**
   * The reply's prose as it currently reads, for a host whose transcript keeps
   * streaming. Takes precedence over `reply`; reading it in the tooltip keeps
   * the live preview current without rebuilding the rail's rows on every token.
   */
  replyText?: () => string | undefined
}>

/** Lines drawn below this count draw no rail. */
export const CHAT_HISTORY_RAIL_MIN_ITEMS = 2

/**
 * The room the thread keeps at its left while the rail is drawn, when it is wide enough for one
 * (the rail hides below that width rather than sit on the text). From 40rem the thread's own side
 * room is as wide.. The container is the transcript's
 * own `@container/chat-thread` wrapper.
 */
export const CHAT_HISTORY_RAIL_GUTTER = '@min-[26rem]/chat-thread:ps-8'

/** How far down the thread a message's top may sit and still be the one being read. */
const READING_LINE = 0.3
/** Characters of a message the preview shows; the rest is clamped by lines as well. */
const PREVIEW_CHARS = 280

function preview(text: string | undefined): string | undefined {
  const flat = text?.replace(/\s+/gu, ' ').trim()
  if (!flat) return undefined
  return flat.length > PREVIEW_CHARS
    ? `${flat.slice(0, PREVIEW_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
    : flat
}

/** Markdown marks, not the same characters inside words and sums (`user_id`, `C#`, `a > b`). */
const MARKS =
  /`+|\*+(?=\S)|(?<=\S)\*+|(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])|^\s*(?:#{1,6}|>+)\s/gmu

/** A reply's preview: plain words, without the markdown marks its prose carries. */
const replyPreview = (text: string | undefined) => preview(text?.replace(MARKS, ''))

function findTarget(scroller: HTMLElement, item: ChatHistoryRailItem): HTMLElement | undefined {
  return (
    Array.from(scroller.querySelectorAll<HTMLElement>(`[${item.target.attribute}]`)).find(
      (element) => element.getAttribute(item.target.attribute) === item.target.value
    ) ?? undefined
  )
}

/**
 * The items on the page with their elements, in the thread's order. One pass over the thread: this
 * runs on every frame a reply grows or the thread scrolls, so a search per item made each frame of a
 * 300-message conversation cost over 100 ms (adea#449).
 */
function railTargets(
  scroller: HTMLElement,
  items: readonly ChatHistoryRailItem[]
): { key: string; element: HTMLElement }[] {
  const found = new Map<string, HTMLElement>()
  for (const element of scroller.querySelectorAll<HTMLElement>('[data-anchor-id],[data-entry-id]'))
    for (const attribute of ['data-anchor-id', 'data-entry-id'] as const) {
      const value = element.getAttribute(attribute)
      if (value === null) continue
      const id = `${attribute}:${value}`
      if (!found.has(id)) found.set(id, element)
    }
  return items.flatMap((item) => {
    const element = found.get(`${item.target.attribute}:${item.target.value}`)
    return element ? [{ key: item.key, element }] : []
  })
}

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

export function ChatHistoryRail(props: {
  items: () => readonly ChatHistoryRailItem[]
  /** The thread's scrolling element. */
  scroller: () => HTMLElement | undefined
  class?: string
}): JSX.Element {
  const shown = createMemo(() => props.items().length >= CHAT_HISTORY_RAIL_MIN_ITEMS)
  // The label's ordinal needs only the count. Reading the whole array here made
  // every row's label recompute whenever any item changed.
  const count = createMemo(() => props.items().length)
  // The line of the message being read, by key.
  const [current, setCurrent] = createSignal<string>()
  // The line Tab lands on: the one being read, or the one the keyboard last moved to.
  const [focusKey, setFocusKey] = createSignal<string>()
  const buttons = new Map<string, HTMLButtonElement>()

  const measure = () => {
    const scroller = props.scroller()
    const items = props.items()
    if (!scroller || items.length === 0) return
    const lines = railTargets(scroller, items)
    if (lines.length === 0) {
      setCurrent(undefined)
      return
    }
    // At the very end the last message is the one being read, however short its reply.
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2) {
      setCurrent(lines.at(-1)!.key)
      return
    }
    const box = scroller.getBoundingClientRect()
    const line = box.top + box.height * READING_LINE
    // The lines run down the thread, so halving finds the last one above the reading line.
    let low = 0
    let high = lines.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (lines[middle]!.element.getBoundingClientRect().top <= line) low = middle
      else high = middle - 1
    }
    setCurrent(lines[low]!.key)
  }

  // Follow the thread's scrolling, one measurement per frame, and re-measure as items change.
  createEffect(
    () => (shown() ? props.scroller() : undefined),
    (scroller) => {
      if (!scroller) return
      let frame: number | undefined
      const schedule = () => {
        if (frame !== undefined) return
        frame = requestAnimationFrame(() => {
          frame = undefined
          measure()
        })
      }
      scroller.addEventListener('scroll', schedule, { passive: true })
      const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined
      resize?.observe(scroller)
      schedule()
      return () => {
        scroller.removeEventListener('scroll', schedule)
        resize?.disconnect()
        if (frame !== undefined) cancelAnimationFrame(frame)
      }
    }
  )
  createEffect(
    () => props.items(),
    () => {
      if (!shown()) return
      const frame = requestAnimationFrame(measure)
      return () => cancelAnimationFrame(frame)
    }
  )

  const tabStop = createMemo(() => {
    const items = props.items()
    const wanted = focusKey() ?? current()
    return wanted !== undefined && items.some((item) => item.key === wanted)
      ? wanted
      : items.at(-1)?.key
  })

  const jump = (item: ChatHistoryRailItem) => {
    const scroller = props.scroller()
    const element = scroller ? findTarget(scroller, item) : undefined
    if (!element) return
    setCurrent(item.key)
    element.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' })
  }

  const move = (event: KeyboardEvent, index: number) => {
    const items = props.items()
    const next =
      event.key === 'ArrowDown'
        ? Math.min(items.length - 1, index + 1)
        : event.key === 'ArrowUp'
          ? Math.max(0, index - 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : undefined
    if (next === undefined) return
    event.preventDefault()
    const key = items[next]!.key
    setFocusKey(key)
    buttons.get(key)?.focus()
  }

  onCleanup(() => buttons.clear())

  return (
    <Show when={shown()}>
      <nav
        aria-label="Message history"
        data-chat-history-rail=""
        class={cn(
          'pointer-events-none absolute inset-y-0 start-0 z-10 flex w-7 items-center justify-center py-10',
          props.class
        )}
      >
        <ol class="pointer-events-auto m-0 flex max-h-full list-none flex-col p-0">
          {/* Keyed: a reply being written changes its line, and a new line would drop the focus on it. */}
          <For each={props.items()} keyed={(item) => item.key}>
            {(item, index) => {
              const isCurrent = () => current() === item().key
              const label = () =>
                `${item().kind === 'checkpoint' ? 'Jump to checkpoint' : 'Jump to message'} ${
                  index() + 1
                } of ${count()}: ${preview(item().text) ?? ''}`.trim()
              const reply = () => replyPreview(item().replyText?.() ?? item().reply)
              return (
                <li class="flex min-h-0 shrink">
                  {/* Mounted on the line's first hover or focus: a closed preview is not in the page. */}
                  <LazyTooltip
                    placement="right"
                    contentProps={{ class: 'max-w-80 text-start' }}
                    content={
                      <span class="flex flex-col items-start gap-1 wrap-anywhere">
                        <span class="text-xs text-muted-foreground">
                          {item().kind === 'checkpoint' ? 'Checkpoint' : 'You'}
                        </span>
                        <span class="line-clamp-3 font-medium">{preview(item().text) ?? '…'}</span>
                        <Show when={reply()}>
                          {(text) => (
                            <span class="line-clamp-2 text-xs text-muted-foreground">{text()}</span>
                          )}
                        </Show>
                      </span>
                    }
                  >
                    {(tip) => (
                      <Button
                        type="button"
                        variant="ghost"
                        size="2xs"
                        ref={(element: HTMLButtonElement) => {
                          tip.ref(element)
                          buttons.set(item().key, element)
                        }}
                        aria-label={label()}
                        aria-describedby={tip.describedBy()}
                        aria-current={isCurrent() ? 'location' : undefined}
                        tabindex={tabStop() === item().key ? 0 : -1}
                        data-chat-history-line={item().kind}
                        data-current={isCurrent() ? '' : undefined}
                        class="group/line h-3 min-h-1 w-7 shrink justify-start"
                        onPointerEnter={tip.onPointerEnter}
                        onClick={() => jump(item())}
                        onFocus={(event) => {
                          tip.onFocus(event)
                          setFocusKey(item().key)
                        }}
                        onKeyDown={(event) => move(event, index())}
                      >
                        <span
                          aria-hidden="true"
                          class={cn(
                            'block h-0.5 rounded-full transition-all duration-150 motion-reduce:transition-none',
                            item().kind === 'checkpoint'
                              ? 'bg-primary/80'
                              : 'bg-muted-foreground/75',
                            isCurrent()
                              ? 'w-5 bg-foreground'
                              : 'w-3 group-hover/line:w-5 group-hover/line:bg-foreground/70 group-focus-visible/line:w-5'
                          )}
                        />
                      </Button>
                    )}
                  </LazyTooltip>
                </li>
              )
            }}
          </For>
        </ol>
      </nav>
    </Show>
  )
}

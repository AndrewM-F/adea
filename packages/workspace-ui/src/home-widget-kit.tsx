/**
 * What Home widgets draw with: the data Home shows, and the rows, dots, bars, gauges and empty
 * states every built-in widget uses, so a widget from any app reads like Home's own. A widget body
 * (`AppWidget.body`) sits in Home's card; `useWidgetFrame()` from `@adea-ai/app-sdk/shell` gives
 * it the rows it has room for and takes its header.
 */
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Meter } from '@adea-ai/ui/components/ui/meter'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Eye } from '@lucide/solid'
import {
  createContext,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
  useContext,
  type Accessor,
  type Component,
} from 'solid-js'
import type { JSX } from '@solidjs/web'

import { homeGaugeLabel, type HomeSettingsV1, type HomeWidgetPlacement } from './home-settings'
import { sameWidgetItem } from './home-widget-row-equality'
import { keyedRows } from './keyed-rows'
import { visibleClock } from './visible-interval'

/** One pending ask from an agent: a decision, a permission or a question. */
export type HomeApproval = Readonly<{
  id: string
  who: string
  title: string
  detail?: string
  /** What it waits for, in a word or two ("Approval", "Reply"); the notifications panel tags it. */
  need?: string
  /** When it started waiting (ISO), when known; the notifications panel shows how long ago. */
  since?: string
  /** The harness that asks (`claude-code`, `pi`), when known; notifications show its logo. */
  harnessId?: string
  /** The workspace lead (Octy) asks; the notifications panel shows Octy. */
  lead?: true
  choices: readonly Readonly<{ id: string; label: string; primary?: boolean }>[]
}>

/** What a status dot, ring or bar segment says, as a color. */
export type HomeTone = 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'neutral'

export type HomeRow = Readonly<{
  id: string
  title: string
  /** Muted context beside the title. */
  detail?: string
  /** The state in words: the row's tooltip. */
  status?: string
  tone?: HomeTone
  /** The dot pulses: work is happening now. */
  live?: boolean
  /** A short reference before the title, such as `!412`. */
  reference?: string
  /** A short figure at the row's end, such as elapsed time. */
  meta?: string
  /** The viewer was asked to review this one. */
  review?: boolean
}>

export type HomeUsage = Readonly<{
  id: string
  label: string
  /** Subscription quota vs API credit balance (defaults to `'subscription'`). */
  kind?: 'subscription' | 'api_credits'
  /** Provider family key used to align subscription and API columns on Home. */
  family?: string
  /** 0–100 remaining when the provider has a percentage window or credit limit. */
  percentLeft?: number
  /** Formatted credit/cash balance when the provider reports a balance (e.g. `"$14.20"`). */
  balanceLabel?: string
  resets?: string
}>

/**
 * What Home shows. A host fills what it knows; a missing list draws that
 * widget's empty state, and `usage: undefined` draws its "Connect" state.
 */
export type HomeData = Readonly<{
  approvals?: readonly HomeApproval[]
  running?: readonly HomeRow[]
  pullRequests?: readonly HomeRow[]
  usage?: readonly HomeUsage[]
  recent?: readonly HomeRow[]
  tasks?: readonly HomeRow[]
  /** No forge account is connected: Pull requests offers Connect instead of rows. */
  pullRequestsDisconnected?: boolean
  /** An account is connected (or may be), but no figures were read. */
  usageUnavailable?: boolean
  /** The pull requests have never been read: there may be open ones. */
  pullRequestsUnavailable?: boolean
  /** The first read of the tasks failed: there may be open ones. */
  tasksUnavailable?: boolean
  /** Something behind Needs you has never been read: an empty list is not "All clear". */
  needsYouUnavailable?: boolean
  /** The first read of the sessions failed: some may be running. */
  sessionsUnavailable?: boolean
}>

/** Where a widget's header link goes; the host maps each to its surface. */
export type HomeDestination =
  | 'inbox'
  | 'sessions'
  | 'source-control'
  | 'usage'
  | 'kanban'
  /** Settings › Providers, where the subscriptions behind Usage left are connected. */
  | 'providers'

/** The time, read every 15 seconds while shown, on focus, and caught up when seen again. */
export function useNow() {
  const [now, setNow] = createSignal(new Date())
  const read = () => setNow(new Date())
  onSettled(() => {
    const stop = visibleClock(read, 15_000)
    window.addEventListener('focus', read)
    return () => {
      stop()
      window.removeEventListener('focus', read)
    }
  })
  return now
}

/**
 * Gauges a row, two where the card is too narrow for a balance in each. The widths are in ems of
 * the row's `@container` (`text-xs`, the balance's size), so they grow with the text.
 */
export const GAUGE_GRID = {
  2: 'grid-cols-2',
  3: 'grid-cols-2 @min-[21.5em]:grid-cols-3',
  4: 'grid-cols-2 @min-[29em]:grid-cols-4',
} as const

const TONE_FILL: Record<HomeTone, string> = {
  accent: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  info: 'bg-info',
  neutral: 'bg-muted-foreground',
}
/** A row's state as a dot; a live one pulses. */
export function Dot(props: { tone?: HomeTone; live?: boolean }) {
  return (
    <span aria-hidden="true" class="relative flex size-2 shrink-0">
      <Show when={props.live}>
        <span
          class={cn(
            'absolute inline-flex size-full animate-ping rounded-full opacity-50 motion-reduce:animate-none',
            TONE_FILL[props.tone ?? 'neutral']
          )}
        />
      </Show>
      <span
        class={cn('relative inline-flex size-2 rounded-full', TONE_FILL[props.tone ?? 'neutral'])}
      />
    </span>
  )
}

/** Segments a card has room for at their narrowest; more would run past its edge. */
const MAX_SEGMENTS = 40

const EMPTY_TONES: readonly HomeTone[] = []

const sameTones = (left: readonly HomeTone[], right: readonly HomeTone[]) => {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

const appendTones = (segments: HomeTone[], tone: HomeTone, count: number, share: number) => {
  const length = Math.ceil(count * share)
  for (let index = 0; index < length; index += 1) segments.push(tone)
}

/** One pass over the rows: six filters would scan every row six times on each refresh. */
const toneSegments = (rows: readonly HomeRow[]): readonly HomeTone[] => {
  const total = rows.length
  if (total === 0) return EMPTY_TONES
  let accent = 0
  let success = 0
  let warning = 0
  let danger = 0
  let info = 0
  let neutral = 0
  for (let index = 0; index < total; index += 1) {
    const row = rows[index]!
    switch (row.tone ?? 'neutral') {
      case 'accent':
        accent += 1
        break
      case 'success':
        success += 1
        break
      case 'warning':
        warning += 1
        break
      case 'danger':
        danger += 1
        break
      case 'info':
        info += 1
        break
      case 'neutral':
        neutral += 1
        break
    }
  }
  const share = Math.min(1, MAX_SEGMENTS / total)
  const segments: HomeTone[] = []
  // Good to bad, so the bar reads left to right like a grade.
  appendTones(segments, 'success', success, share)
  appendTones(segments, 'accent', accent, share)
  appendTones(segments, 'info', info, share)
  appendTones(segments, 'warning', warning, share)
  appendTones(segments, 'danger', danger, share)
  appendTones(segments, 'neutral', neutral, share)
  return segments
}

/**
 * A widget's rows at a glance: one segment per row, colored by its state, good to bad. A long list
 * is drawn in proportion, with at least one segment for each state it has.
 */
export function ToneBar(props: { rows: readonly HomeRow[]; label: string }) {
  const tones = createMemo<readonly HomeTone[]>((previous) => {
    const next = toneSegments(props.rows)
    return previous !== undefined && sameTones(previous, next) ? previous : next
  })
  return (
    <div
      role="img"
      aria-label={props.label}
      class={cn('flex h-1 min-w-0 px-2', props.rows.length > MAX_ROWS ? 'gap-px' : 'gap-0.5')}
    >
      <For each={tones()}>
        {(tone) => <span class={cn('min-w-0 flex-1 rounded-full', TONE_FILL[tone])} />}
      </For>
    </div>
  )
}

/** One state per tone, counted, for a bar's accessible name: "2 Checks passed, 1 Checks failing". */
export const toneSummary = (rows: readonly HomeRow[]) => {
  const total = rows.length
  if (total === 0) return ''
  const counts = new Map<string, number>()
  for (let index = 0; index < total; index += 1) {
    const status = rows[index]!.status
    let name = 'Open'
    if (status !== undefined && status !== null) {
      const separator = status.lastIndexOf(' · ')
      name = separator === -1 ? status : status.slice(separator + 3)
    }
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  let summary = ''
  for (const [name, count] of counts) {
    summary = summary ? `${summary}, ${count} ${name}` : `${count} ${name}`
  }
  return summary
}

export function UsageBarRow(row: HomeUsage) {
  const label = createMemo(() => row.label)
  const balanceLabel = createMemo(() => row.balanceLabel)
  const percentLeft = createMemo(() => row.percentLeft)
  const resets = createMemo(() => row.resets)
  const shownBalance = () => {
    const balance = balanceLabel()
    if (balance !== undefined) return balance
    const percent = percentLeft()
    return percent !== undefined ? `${Math.round(percent)}%` : '—'
  }
  return (
    <div class="flex min-w-0 flex-col gap-1 px-2 pb-1" title={resets()}>
      <span class="flex min-w-0 items-baseline gap-2 text-sm">
        <span class="truncate" title={label()}>
          {label()}
        </span>
        <span class="ms-auto shrink-0 font-semibold tabular-nums">{shownBalance()}</span>
      </span>
      {/* The tooltip only shows on hover: when it resets is in the row for a screen reader too. */}
      <Show when={resets()}>
        <span class="sr-only">{resets()}</span>
      </Show>
      <Show when={percentLeft() !== undefined}>
        <Progress
          aria-label={`${label()} left`}
          hideValue
          value={Math.max(0, Math.min(100, percentLeft() ?? 0))}
        />
      </Show>
    </div>
  )
}

/**
 * One subscription or API credit account as a compact semicircle (or balance tile when there is
 * no percentage denominator) with its short name.
 */
export function UsageGauge(props: { usage: HomeUsage; onOpen?: () => void }) {
  const label = createMemo(() => props.usage.label)
  const balanceLabel = createMemo(() => props.usage.balanceLabel)
  const resets = createMemo(() => props.usage.resets)
  const percentLeft = createMemo(() => props.usage.percentLeft)
  const hasPercent = () => percentLeft() !== undefined
  const value = createMemo(() => Math.round(Math.max(0, Math.min(100, percentLeft() ?? 0))))
  const shortLabel = createMemo(() => homeGaugeLabel(label()))
  const tooltip = () => {
    const product = label()
    const balance = balanceLabel()
    const reset = resets()
    let text = product
    if (balance) text = text ? `${text} · ${balance}` : balance
    if (reset) text = text ? `${text} · ${reset}` : reset
    return text
  }
  const ariaValueText = () => {
    const balance = balanceLabel()
    const valueText = balance ? `${balance} left (${value()}%)` : `${value()}% left`
    const reset = resets()
    return reset ? `${valueText}, ${reset}` : valueText
  }
  // Accent while a quarter is left, warning under it, danger under a tenth.
  return (
    <Button
      variant="ghost"
      size="2xs"
      class="h-auto w-full min-w-0 flex-col"
      onClick={props.onOpen}
    >
      <Show
        when={hasPercent()}
        fallback={
          <div
            class="my-1.5 flex w-full min-w-0 flex-col items-center justify-center gap-0.5 py-1 *:max-w-full"
            title={tooltip()}
          >
            <span
              class={cn(
                'truncate font-semibold tabular-nums text-foreground',
                (balanceLabel()?.length ?? 0) > 6 ? 'text-xs' : 'text-sm'
              )}
            >
              {balanceLabel() ?? '—'}
            </span>
            <span class="truncate text-2xs text-muted-foreground">{shortLabel()}</span>
          </div>
        }
      >
        <Meter
          shape="semicircle"
          value={value()}
          low={10}
          high={24}
          optimum={100}
          label={shortLabel()}
          aria-valuetext={ariaValueText()}
          title={tooltip()}
          class="my-1.5 w-full"
        />
      </Show>
    </Button>
  )
}

/** How much of a list is done, as a small ring beside its count. */
export function DoneRing(props: { done: number; total: number }) {
  return (
    <svg
      viewBox="0 0 18 18"
      class="size-4 shrink-0"
      role="img"
      aria-label={`${props.done} of ${props.total} done`}
    >
      <circle cx="9" cy="9" r="7" fill="none" stroke-width="3" class="stroke-foreground/15" />
      <circle
        cx="9"
        cy="9"
        r="7"
        fill="none"
        stroke-width="3"
        stroke-linecap="round"
        pathLength="100"
        stroke-dasharray={`${props.total ? (props.done / props.total) * 100 : 0} 100`}
        transform="rotate(-90 9 9)"
        class={cn('stroke-primary', { invisible: props.done === 0 })}
      />
    </svg>
  )
}

/** One card on Home: a widget, placed and titled, with its body drawn in Home's card. */
export type HomeWidgetEntry = HomeWidgetPlacement &
  Readonly<{
    title: string
    icon: Component<{ class?: string }>
    /** The card's body; it reads its rows and sets the header through `useWidgetFrame()`. */
    body: () => JSX.Element
  }>

/** Items rendered per widget; more than any screen shows. */
export const MAX_ROWS = 24

/** Items a widget had no room for: past the rows it shows, and past what it renders at all. */
export function hiddenItems(total: number, shown: number): number {
  return Math.max(0, Math.min(total, MAX_ROWS) - shown) + Math.max(0, total - MAX_ROWS)
}

/** Home's own settings, for the built-in widgets that keep a choice there (Usage left's view). */
export type HomeSettingsStore = Readonly<{
  settings: () => HomeSettingsV1
  update(next: HomeSettingsV1): void
}>

const HomeSettingsContext = createContext<HomeSettingsStore | undefined>(undefined)

export const HomeSettingsProvider = HomeSettingsContext

/** Home's settings; undefined outside Home. */
export function useHomeSettings(): HomeSettingsStore | undefined {
  return useContext(HomeSettingsContext)
}

/** A loading widget's body: two dim lines the height of real rows, so nothing jumps when data lands. */
export function WidgetPlaceholder(props: { label?: string }) {
  return (
    <LoadingSkeleton label={props.label ?? 'Loading'} shape="lines" count={2} class="mx-2 my-1.5" />
  )
}

export function Empty(props: { icon?: JSX.Element; children: JSX.Element }) {
  return (
    <p class="flex min-w-0 items-center gap-2 px-2 py-1.5 text-sm text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0">
      {props.icon}
      <span class="min-w-0">{props.children}</span>
    </p>
  )
}

type HomeRowSlot<T> = Readonly<{ key: string; slot: number; item: T }>

/**
 * A widget's list. Every item renders so its height can be measured; items
 * past `visible` sit out of the flow, invisible, until Home has room for them.
 */
export function RowList<T>(props: {
  items: readonly T[]
  visible: number
  gap?: 'tight' | 'loose'
  /** What stays the same about an item across refreshes. */
  rowKey: (item: T, slot: number) => string
  children: (item: Accessor<T>) => JSX.Element
}) {
  // A row belongs to its item: a refresh that moves it or changes what it says (an elapsed time
  // does every minute) updates it in place, with any focus in it. Items are plain data, so equal
  // JSON means nothing to update. Reusing unchanged slot entries keeps equal refreshes from
  // allocating rows or waking keyed entries; structural equality avoids two JSON strings per row.
  const used = new Map<string, number>()
  const scratch: HomeRowSlot<T>[] = []
  const projection = createMemo<readonly HomeRowSlot<T>[]>((previous) => {
    const items = props.items
    const limit = Math.min(items.length, MAX_ROWS)
    used.clear()
    scratch.length = limit
    let sameOrder = previous !== undefined && previous.length === limit
    for (let slot = 0; slot < limit; slot += 1) {
      const item = items[slot]!
      const base = props.rowKey(item, slot)
      const repeat = used.get(base) ?? 0
      used.set(base, repeat + 1)
      const key = repeat ? `${base}#${repeat}` : base
      const old = previous?.[slot]
      const entry: HomeRowSlot<T> =
        old !== undefined && old.slot === slot && old.key === key && sameWidgetItem(old.item, item)
          ? old
          : { key, slot, item }
      scratch[slot] = entry
      if (sameOrder && previous![slot] !== entry) sameOrder = false
    }
    if (sameOrder) return previous!
    return scratch.slice(0, limit)
  })
  const slots = keyedRows(
    () => projection(),
    (entry) => entry.key,
    (previous, next) => previous === next
  )
  return (
    <div
      data-home-list
      class={cn('relative flex min-w-0 flex-col', {
        'gap-1': props.gap === 'tight',
        'gap-2': props.gap === 'loose',
      })}
    >
      <For each={slots()}>
        {(row) => (
          <div
            data-home-row
            class={cn('flex min-w-0 flex-col', {
              'invisible absolute inset-x-0 top-0': row.item().slot >= props.visible,
            })}
            aria-hidden={row.item().slot >= props.visible ? 'true' : undefined}
          >
            {props.children(() => row.item().item)}
          </div>
        )}
      </For>
    </div>
  )
}

const homeRowKey = (row: HomeRow) => row.id

/** One line per row: state dot, reference, title, muted context, then a figure at the end. */
export function Rows(props: {
  rows?: readonly HomeRow[]
  visible: number
  empty: string
  onOpen?: (id: string) => void
}) {
  return (
    <Show when={props.rows?.length} fallback={<Empty>{props.empty}</Empty>}>
      <RowList items={props.rows!} visible={props.visible} rowKey={homeRowKey}>
        {(row) => (
          <ListRow
            as="button"
            type="button"
            class="text-start"
            dense
            tooltip={row().status}
            leading={<Dot tone={row().tone} live={row().live} />}
            trailing={
              row().review || row().meta ? (
                <>
                  <Show when={row().review}>
                    <Eye class="size-3.5 text-primary" aria-label="Review requested" />
                  </Show>
                  <Show when={row().meta}>
                    <span class="font-mono text-xs tabular-nums">{row().meta}</span>
                  </Show>
                </>
              ) : undefined
            }
            onClick={() => props.onOpen?.(row().id)}
          >
            <span class="flex min-w-0 items-baseline gap-2">
              <Show when={row().reference}>
                <span class="max-w-1/2 shrink-0 truncate font-mono text-xs text-muted-foreground">
                  {row().reference}
                </span>
              </Show>
              <span class="min-w-0 truncate font-medium">{row().title}</span>
              <Show when={row().detail}>
                <span
                  class={cn(
                    'truncate text-xs text-muted-foreground',
                    // Beside a reference it says whose number that is, so a long title gives way.
                    row().reference ? 'max-w-2/5 shrink-0' : 'min-w-0 flex-1 basis-0'
                  )}
                >
                  {row().detail}
                </span>
              </Show>
              {/* The dot says it in color and the tooltip only on hover: the row's name says it too. */}
              <Show when={row().status}>
                <span class="sr-only">{row().status}</span>
              </Show>
            </span>
          </ListRow>
        )}
      </RowList>
    </Show>
  )
}

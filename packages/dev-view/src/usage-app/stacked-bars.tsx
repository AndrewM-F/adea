/*
 * The Usage chart: stacked bars per period, one colour per agent. Drawn in SVG with geometry on
 * attributes (the resources sheet's approach), so it needs no charting library and follows the
 * theme's `--chart-*` tokens. The legend and an accessible summary sit beside it.
 *
 * The plot is drawn in real pixels at a fixed height: its width is measured, never stretched, so
 * two months of bars read like thirty days do. Bars keep a maximum width and sit centred in their
 * slot, and labels thin out when the slots get narrow.
 */
import { For, createMemo, createSignal, onCleanup, onMount } from 'solid-js'

export type StackedSeries = Readonly<{ label: string; data: readonly number[]; color: string }>

/** The plot's height in pixels, labels included (the 30-day day view's proportions). */
export const CHART_HEIGHT = 240
const LABEL_BAND = 22
const PLOT = CHART_HEIGHT - LABEL_BAND
const AXIS = 48
const MAX_BAR = 44
/** Width used before the first measurement (and in tests without layout). */
const FALLBACK_WIDTH = 640

/** A round axis maximum at or above the tallest stack (1, 2, 2.5 or 5 × 10ⁿ). */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) if (step * magnitude >= value) return step * magnitude
  return 10 * magnitude
}

/** Bar geometry for `count` periods across `width` pixels of plot. */
export function barLayout(count: number, width: number) {
  const slots = Math.max(count, 1)
  const band = Math.max(width - AXIS, 1) / slots
  const bar = Math.max(2, Math.min(MAX_BAR, band * 0.7))
  // Every label when they fit (about 44 px each), else every n-th, always keeping the newest.
  const every = Math.max(1, Math.ceil(44 / band))
  return {
    band,
    bar,
    x: (index: number) => AXIS + index * band + (band - bar) / 2,
    labelShown: (index: number) => (count - 1 - index) % every === 0,
  }
}

export function StackedBars(props: {
  labels: readonly string[]
  series: readonly StackedSeries[]
  format: (value: number) => string
  summary: string
}) {
  const [host, setHost] = createSignal<HTMLDivElement>()
  const [width, setWidth] = createSignal(FALLBACK_WIDTH)
  onMount(() => {
    const element = host()
    if (!element) return
    const measure = () => {
      const measured = element.clientWidth
      if (measured > 0) setWidth(Math.round(measured))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    onCleanup(() => observer.disconnect())
  })

  // One pass per report: every bar, tick and title reads these instead of re-adding the stacks.
  const totals = createMemo(() =>
    props.labels.map((_, index) =>
      props.series.reduce((sum, entry) => sum + (entry.data[index] ?? 0), 0)
    )
  )
  const max = createMemo(() => niceMax(Math.max(0, ...totals())))
  const y = (value: number) => PLOT - (value / max()) * (PLOT - 6)
  const layout = createMemo(() => barLayout(props.labels.length, width()))
  const ticks = () => [0, 1 / 3, 2 / 3, 1].map((fraction) => fraction * max())

  return (
    <figure class="dev-usage__figure">
      <div class="dev-usage__plot" ref={setHost}>
        <svg
          class="dev-usage__bars"
          width={width()}
          height={CHART_HEIGHT}
          viewBox={`0 0 ${width()} ${CHART_HEIGHT}`}
          role="img"
          aria-label={props.summary}
        >
          <For each={ticks()}>
            {(tick) => (
              <>
                <line
                  class="dev-usage__gridline"
                  x1={AXIS}
                  x2={width()}
                  y1={y(tick)}
                  y2={y(tick)}
                />
                <text class="dev-usage__tick" x={AXIS - 8} y={y(tick) + 4} text-anchor="end">
                  {props.format(tick)}
                </text>
              </>
            )}
          </For>
          <For each={props.labels}>
            {(label, index) => {
              const x = () => layout().x(index())
              const segments = () => {
                let base = 0
                return props.series.map((entry) => {
                  const value = entry.data[index()] ?? 0
                  const segment = { color: entry.color, from: base, to: base + value }
                  base += value
                  return segment
                })
              }
              return (
                <g>
                  <title>
                    {label}: {props.format(totals()[index()] ?? 0)}
                  </title>
                  <For each={segments()}>
                    {(segment) => (
                      <rect
                        x={x()}
                        y={y(segment.to)}
                        width={layout().bar}
                        height={Math.max(0, y(segment.from) - y(segment.to))}
                        fill={segment.color}
                      />
                    )}
                  </For>
                  {layout().labelShown(index()) && (
                    <text
                      class="dev-usage__tick"
                      x={x() + layout().bar / 2}
                      y={PLOT + 16}
                      text-anchor="middle"
                    >
                      {label}
                    </text>
                  )}
                </g>
              )
            }}
          </For>
        </svg>
      </div>
      <figcaption class="dev-usage__legend">
        <For each={props.series}>
          {(entry) => (
            <span class="dev-usage__legend-item">
              <svg class="dev-usage__dot" viewBox="0 0 8 8" aria-hidden="true">
                <rect width="8" height="8" rx="2" fill={entry.color} />
              </svg>
              {entry.label}
            </span>
          )}
        </For>
      </figcaption>
    </figure>
  )
}

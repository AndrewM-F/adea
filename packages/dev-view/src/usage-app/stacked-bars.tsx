/*
 * The Usage chart: stacked bars per period, one colour per agent. Drawn in SVG with geometry on
 * attributes (the resources sheet's approach), so it needs no charting library and follows the
 * theme's `--chart-*` tokens. The legend and an accessible summary sit beside it.
 *
 * The plot is drawn in real pixels at a fixed height: its width is measured, never stretched, so
 * two months of bars read like thirty days do. Bars keep a maximum width and sit centred in their
 * slot, and labels thin out when the slots get narrow.
 *
 * The axis and label room come from the labels as drawn: two hidden probes in the tick font hold
 * the widest value and period label, so "$1,000" or a larger UI font widens the axis and deepens
 * the label band instead of clipping (the font follows the Appearance UI size and Cmd +/-).
 *
 * The pointer reads one period's total from its bar's title. The keyboard reads the same through a
 * slider over the plot: the arrow keys move along the periods and the total shows above the bars.
 */
import { Slider } from '@adea-ai/ui/components/ui/slider'
import { For, Show, createMemo, createSignal, onSettled } from 'solid-js'

export type StackedSeries = Readonly<{ label: string; data: readonly number[]; color: string }>

/** The plot's height in pixels, labels included (the 30-day day view's proportions). */
export const CHART_HEIGHT = 240
/** The label band and axis at the default font, and the least they ever are. */
const LABEL_BAND = 22
const AXIS = 48
/** Room between a value label and the plot, and between period labels. */
const AXIS_GAP = 8
const LABEL_GAP = 8
const MAX_BAR = 44
/** Width used before the first measurement (and in tests without layout). */
const FALLBACK_WIDTH = 640

/** Rounded so that decimal steps add up exactly (three of 0.1 are 0.3). */
const exact = (n: number) => Number(n.toPrecision(6))

/** The value axis: up to four round steps (1, 2, 2.5 or 5 × 10ⁿ), the last at or above `value`. */
export function valueTicks(value: number): number[] {
  const tallest = value > 0 ? value : 1
  const magnitude = 10 ** Math.floor(Math.log10(tallest / 4))
  const step = [1, 2, 2.5, 5, 10].map((n) => n * magnitude).find((n) => n * 4 >= tallest)!
  return Array.from({ length: Math.ceil(exact(tallest / step)) + 1 }, (_, i) => exact(i * step))
}

/** The longest of `texts` by character count: the probe's stand-in for the widest label. */
function widest(texts: readonly string[]): string {
  return texts.reduce((longest, text) => (text.length > longest.length ? text : longest), '')
}

/**
 * Bar geometry for `count` periods across `width` pixels of plot, with the value axis `axis`
 * pixels wide and each period label `label` pixels wide at most.
 */
export function barLayout(count: number, width: number, axis = AXIS, label = 36) {
  const slots = Math.max(count, 1)
  const band = Math.max(width - axis, 1) / slots
  const bar = Math.max(2, Math.min(MAX_BAR, band * 0.7))
  // Every label when they fit, else every n-th, always keeping the newest.
  // The newest label moves in when its bar is narrower than it is, so it stays inside the plot.
  const inset = Math.max(0, (label - band) / 2)
  const every = Math.max(1, Math.ceil((label + LABEL_GAP + inset) / band))
  return {
    band,
    bar,
    x: (index: number) => axis + index * band + (band - bar) / 2,
    /** Where a period's label is centred. */
    labelX: (index: number) =>
      Math.min(axis + (index + 0.5) * band, axis + slots * band - label / 2),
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
  const [valueProbe, setValueProbe] = createSignal<HTMLSpanElement>()
  const [labelProbe, setLabelProbe] = createSignal<HTMLSpanElement>()
  const [width, setWidth] = createSignal(FALLBACK_WIDTH)
  const [valueText, setValueText] = createSignal({ width: 0, height: 0 })
  const [labelText, setLabelText] = createSignal({ width: 0, height: 0 })
  onSettled(() => {
    const element = host()
    if (!element) return
    const measure = () => {
      const measured = element.clientWidth
      if (measured > 0) setWidth(Math.round(measured))
      const value = valueProbe()
      if (value) setValueText({ width: value.offsetWidth, height: value.offsetHeight })
      const label = labelProbe()
      if (label) setLabelText({ width: label.offsetWidth, height: label.offsetHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    // The probes resize with their text and font, the host with the card.
    const observer = new ResizeObserver(measure)
    for (const target of [element, valueProbe(), labelProbe()]) if (target) observer.observe(target)
    return () => observer.disconnect()
  })

  // One pass per report: every bar, tick and title reads these instead of re-adding the stacks.
  const totals = createMemo(() =>
    props.labels.map((_, index) =>
      props.series.reduce((sum, entry) => sum + (entry.data[index] ?? 0), 0)
    )
  )
  const ticks = createMemo(() => valueTicks(Math.max(0, ...totals())))
  const max = () => ticks().at(-1)!
  const axis = () => Math.max(AXIS, Math.ceil(valueText().width) + AXIS_GAP)
  const labelBand = () => Math.max(LABEL_BAND, Math.ceil(labelText().height) + 6)
  const plot = () => CHART_HEIGHT - labelBand()
  // The top tick's label is centred on its line: leave half a line above it.
  const top = () => Math.max(6, Math.ceil(valueText().height / 2))
  const y = (value: number) => plot() - (value / max()) * (plot() - top())
  const layout = createMemo(() =>
    barLayout(props.labels.length, width(), axis(), Math.ceil(labelText().width) || 36)
  )

  // The period the keyboard reads, counted from the newest so a longer range keeps its place.
  const [focused, setFocused] = createSignal(false)
  const [back, setBack] = createSignal(0)
  const last = () => Math.max(0, props.labels.length - 1)
  const current = () => Math.max(0, last() - back())
  const reading = (index: number) =>
    `${props.labels[index] ?? ''}: ${props.format(totals()[index] ?? 0)}`
  const readoutX = () => layout().x(current()) + layout().bar / 2
  // Text by an edge of the plot runs inward, so none of it is cut off.
  const readoutAnchor = () => {
    const place = (readoutX() - axis()) / Math.max(1, width() - axis())
    return place < 0.25 ? 'start' : place > 0.75 ? 'end' : 'middle'
  }

  return (
    <figure class="dev-usage__figure">
      <div class="dev-usage__plot" ref={setHost}>
        <span class="dev-usage__tick dev-usage__probe" aria-hidden="true" ref={setValueProbe}>
          {widest(ticks().map(props.format))}
        </span>
        <span class="dev-usage__tick dev-usage__probe" aria-hidden="true" ref={setLabelProbe}>
          {widest(props.labels)}
        </span>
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
                  x1={axis()}
                  x2={width()}
                  y1={y(tick)}
                  y2={y(tick)}
                />
                <text
                  class="dev-usage__tick"
                  x={axis() - AXIS_GAP}
                  y={y(tick)}
                  dominant-baseline="central"
                  text-anchor="end"
                >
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
                      x={layout().labelX(index())}
                      y={plot() + 4}
                      dominant-baseline="hanging"
                      text-anchor="middle"
                    >
                      {label}
                    </text>
                  )}
                </g>
              )
            }}
          </For>
          <Show when={focused()}>
            <line
              class="dev-usage__cursor-line"
              x1={readoutX()}
              x2={readoutX()}
              y1={top()}
              y2={plot()}
            />
            <text
              class="dev-usage__readout"
              x={readoutX()}
              y={2}
              dominant-baseline="hanging"
              text-anchor={readoutAnchor()}
            >
              {reading(current())}
            </text>
          </Show>
        </svg>
        <div
          class="dev-usage__cursor"
          onFocusIn={() => setFocused(true)}
          onFocusOut={() => setFocused(false)}
        >
          <Slider
            aria-label="Period on the chart"
            minValue={0}
            maxValue={last()}
            value={[current()]}
            format={(index: number) => reading(index)}
            onChange={([index]) => setBack(last() - (index ?? last()))}
          />
        </div>
      </div>
      {/* The bars' numbers: the picture gives a period's total only to the pointer. */}
      <div class="sr-only">
        <table aria-label={props.summary}>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <For each={props.series}>{(entry) => <th scope="col">{entry.label}</th>}</For>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.labels}>
              {(label, index) => (
                <tr>
                  <th scope="row">{label}</th>
                  <For each={props.series}>
                    {(entry) => <td>{props.format(entry.data[index()] ?? 0)}</td>}
                  </For>
                  <td>{props.format(totals()[index()] ?? 0)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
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

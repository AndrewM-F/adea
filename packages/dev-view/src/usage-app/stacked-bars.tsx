/*
 * The Usage chart: stacked bars per period, one colour per agent. Drawn in SVG with geometry on
 * attributes (the resources sheet's approach), so it needs no charting library and follows the
 * theme's `--chart-*` tokens. The legend and an accessible summary sit beside it.
 */
import { For, createMemo } from 'solid-js'

export type StackedSeries = Readonly<{ label: string; data: readonly number[]; color: string }>

const HEIGHT = 200
const AXIS = 44

/** A round axis maximum at or above the tallest stack (1, 2, 2.5 or 5 × 10ⁿ). */
function niceMax(value: number): number {
  if (!(value > 0)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) if (step * magnitude >= value) return step * magnitude
  return 10 * magnitude
}

export function StackedBars(props: {
  labels: readonly string[]
  series: readonly StackedSeries[]
  format: (value: number) => string
  summary: string
}) {
  const width = () => Math.max(props.labels.length, 1) * 40
  // One pass per report: every bar, tick and title reads these instead of re-adding the stacks.
  const totals = createMemo(() =>
    props.labels.map((_, index) =>
      props.series.reduce((sum, entry) => sum + (entry.data[index] ?? 0), 0)
    )
  )
  const max = createMemo(() => niceMax(Math.max(0, ...totals())))
  const y = (value: number) => HEIGHT - (value / max()) * HEIGHT
  const band = () => width() / Math.max(props.labels.length, 1)
  const barWidth = () => band() * 0.7
  const ticks = () => [0, 1 / 3, 2 / 3, 1].map((fraction) => fraction * max())

  return (
    <figure class="dev-usage__figure">
      <svg
        class="dev-usage__bars"
        viewBox={`0 0 ${AXIS + width()} ${HEIGHT + 20}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={props.summary}
      >
        <For each={ticks()}>
          {(tick) => (
            <>
              <line
                class="dev-usage__grid"
                x1={AXIS}
                x2={AXIS + width()}
                y1={y(tick)}
                y2={y(tick)}
              />
              <text class="dev-usage__tick" x={AXIS - 6} y={y(tick) + 4} text-anchor="end">
                {props.format(tick)}
              </text>
            </>
          )}
        </For>
        <For each={props.labels}>
          {(label, index) => {
            const x = () => AXIS + index() * band() + band() * 0.15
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
                      width={barWidth()}
                      height={Math.max(0, y(segment.from) - y(segment.to))}
                      fill={segment.color}
                    />
                  )}
                </For>
                <text
                  class="dev-usage__tick"
                  x={x() + barWidth() / 2}
                  y={HEIGHT + 15}
                  text-anchor="middle"
                >
                  {label}
                </text>
              </g>
            )
          }}
        </For>
      </svg>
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

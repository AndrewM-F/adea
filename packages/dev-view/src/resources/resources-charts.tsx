/*
 * Small SVG charts for the resources sheet. Geometry rides SVG attributes
 * (viewBox coordinates, not inline styles) and colour rides the
 * `dev-resources__*` hooks, so the theme tokens decide every hue.
 */
import { For, Show } from 'solid-js'
import { cn } from '@adea-ai/ui/lib/utils'

import {
  barSegments,
  formatSize,
  sparklinePoints,
  trendGeometry,
  type TrendPoint,
} from './resources-view-model'

export function Sparkline(props: {
  values: readonly number[]
  /** `adea` and `elsewhere` match the memory bar's parts; `cpu` the CPU tile. */
  tone?: 'neutral' | 'warning' | 'cpu' | 'adea' | 'elsewhere'
  label?: string
  width?: number
  height?: number
}) {
  const width = () => props.width ?? 72
  const height = () => props.height ?? 20
  return (
    <Show
      when={props.values.length > 0}
      fallback={
        <svg
          class="dev-resources__spark dev-resources__spark--empty"
          viewBox={`0 0 ${width()} ${height()}`}
          aria-hidden="true"
        >
          <line x1="0" y1={height() / 2} x2={width()} y2={height() / 2} />
        </svg>
      }
    >
      <svg
        class={cn('dev-resources__spark', {
          'dev-resources__spark--warning': props.tone === 'warning',
          'dev-resources__spark--cpu': props.tone === 'cpu',
          'dev-resources__spark--adea': props.tone === 'adea',
          'dev-resources__spark--elsewhere': props.tone === 'elsewhere',
        })}
        viewBox={`0 0 ${width()} ${height()}`}
        preserveAspectRatio="none"
        role={props.label ? 'img' : undefined}
        aria-label={props.label}
        aria-hidden={props.label ? undefined : 'true'}
      >
        <polygon
          class="dev-resources__spark-area"
          points={sparklineArea(
            sparklinePoints(props.values, width(), height()),
            width(),
            height()
          )}
        />
        <polyline points={sparklinePoints(props.values, width(), height())} />
      </svg>
    </Show>
  )
}

/** The area under a sparkline: its points closed along the bottom edge. */
function sparklineArea(points: string, width: number, height: number): string {
  return points === '' ? '' : `0,${height} ${points} ${width},${height}`
}

/** A detail-view history chart: the trend, a dashed threshold line when one
 * is in range, and a time axis under it naming how long ago each end is. */
export function TrendChart(props: {
  samples: readonly TrendPoint[]
  tone?: 'neutral' | 'warning' | 'cpu'
  label: string
  /** Reads a sample out, so the chart's name can say what the line shows. */
  format: (value: number) => string
  /** Value of the threshold line, in the samples' unit. */
  threshold?: number
  /** Names the threshold under the chart, e.g. `Limit 2 GB`. */
  thresholdLabel?: string
  now?: number
}) {
  const width = 240
  const height = 64
  const geometry = () =>
    trendGeometry(props.samples, {
      width,
      height,
      ...(props.threshold !== undefined ? { threshold: props.threshold } : {}),
      ...(props.now !== undefined ? { now: props.now } : {}),
    })
  // The line and its labels are drawn for the eye: the name carries what they show.
  const name = () => {
    const values = props.samples.map((sample) => sample.value)
    const [first, last] = [values[0], values.at(-1)]
    if (first === undefined || last === undefined) return props.label
    const read = props.format
    return [
      `${props.label}: ${read(first)} ${geometry().startLabel}, ${read(last)} ${geometry().endLabel}`,
      `lowest ${read(Math.min(...values))}, highest ${read(Math.max(...values))}`,
      ...(props.thresholdLabel ? [props.thresholdLabel] : []),
    ].join('. ')
  }
  return (
    <div class="dev-resources__trend">
      <Show
        when={geometry().points !== ''}
        fallback={
          <svg
            class="dev-resources__spark dev-resources__spark--empty dev-resources__trend-plot"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line x1="0" y1={height / 2} x2={width} y2={height / 2} />
          </svg>
        }
      >
        <svg
          class={cn('dev-resources__spark dev-resources__trend-plot', {
            'dev-resources__spark--warning': props.tone === 'warning',
            'dev-resources__spark--cpu': props.tone === 'cpu',
          })}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={name()}
        >
          <Show when={geometry().thresholdY}>
            {(y) => (
              <line class="dev-resources__trend-threshold" x1="0" y1={y()} x2={width} y2={y()} />
            )}
          </Show>
          <polyline points={geometry().points} />
        </svg>
      </Show>
      <div class="dev-resources__trend-axis" aria-hidden="true">
        <span>{geometry().startLabel}</span>
        <Show when={props.thresholdLabel}>
          {(text) => (
            <span class="dev-resources__trend-threshold-label">
              <span class="dev-resources__trend-threshold-swatch" />
              {text()}
            </span>
          )}
        </Show>
        <span>{geometry().endLabel}</span>
      </div>
    </div>
  )
}

export type BarPart = Readonly<{
  value: number | undefined
  tone: 'adea' | 'elsewhere' | 'other' | 'free' | 'source' | 'build' | 'retained'
}>

/** A segmented bar; `label` names every part for assistive tech. */
export function SegmentBar(props: { parts: readonly BarPart[]; label: string }) {
  const layout = () => {
    const widths = barSegments(props.parts.map((part) => part.value))
    let x = 0
    return props.parts.map((part, index) => {
      const width = widths[index] ?? 0
      const segment = { tone: part.tone, x, width }
      x += width
      return segment
    })
  }
  return (
    <svg
      class="dev-resources__bar"
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      role="img"
      aria-label={props.label}
    >
      <rect class="dev-resources__bar-track" x="0" y="0" width="100" height="8" rx="1.5" />
      <For each={layout()}>
        {(segment) => (
          <Show when={segment.width > 0}>
            <rect
              class={cn('dev-resources__bar-part', {
                'dev-resources__bar-part--adea': segment.tone === 'adea',
                'dev-resources__bar-part--elsewhere': segment.tone === 'elsewhere',
                'dev-resources__bar-part--other': segment.tone === 'other',
                'dev-resources__bar-part--free': segment.tone === 'free',
                'dev-resources__bar-part--source': segment.tone === 'source',
                'dev-resources__bar-part--build': segment.tone === 'build',
                'dev-resources__bar-part--retained': segment.tone === 'retained',
              })}
              x={segment.x}
              y="0"
              width={Math.max(0, segment.width - 0.4)}
              height="8"
              rx="1.5"
            />
          </Show>
        )}
      </For>
    </svg>
  )
}

/** A legend swatch matching a bar part. */
export function Swatch(props: { tone: BarPart['tone'] }) {
  return (
    <span
      aria-hidden="true"
      class={cn('dev-resources__swatch', {
        'dev-resources__bar-part--adea': props.tone === 'adea',
        'dev-resources__bar-part--elsewhere': props.tone === 'elsewhere',
        'dev-resources__bar-part--other': props.tone === 'other',
        'dev-resources__bar-part--free': props.tone === 'free',
        'dev-resources__bar-part--source': props.tone === 'source',
        'dev-resources__bar-part--build': props.tone === 'build',
        'dev-resources__bar-part--retained': props.tone === 'retained',
      })}
    />
  )
}

/** A headline size with its unit set smaller beside the number (`50.8` `GB`). */
export function HeroSize(props: { bytes: number | undefined }) {
  const parts = () => {
    const text = formatSize(props.bytes)
    const space = text.lastIndexOf(' ')
    return space > 0 ? [text.slice(0, space), text.slice(space + 1)] : [text, '']
  }
  return (
    <span class="dev-resources__hero-value">
      {parts()[0]}
      <Show when={parts()[1]}>
        {(unit) => <span class="dev-resources__hero-unit">{unit()}</span>}
      </Show>
    </span>
  )
}

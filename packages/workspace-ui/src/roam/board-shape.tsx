import type { BoardColor, BoardFill, BoardNewItem, BoardStroke } from '@adea-ai/types/roam/canvas'
import { For, Match, Show, Switch } from 'solid-js'

import { STROKE_WIDTH, TEXT_LINE, textLines } from './board-model'

/** Roam names colours; each is drawn from the reader's own theme, so it reads in light and dark. */
const LINE: Record<BoardColor, string> = {
  ink: 'stroke-foreground',
  gray: 'stroke-muted-foreground',
  red: 'stroke-chart-6',
  orange: 'stroke-warning',
  yellow: 'stroke-chart-5',
  green: 'stroke-chart-4',
  blue: 'stroke-chart-1',
  violet: 'stroke-chart-2',
}
export const BOARD_FILL: Record<BoardColor, string> = {
  ink: 'fill-foreground',
  gray: 'fill-muted-foreground',
  red: 'fill-chart-6',
  orange: 'fill-warning',
  yellow: 'fill-chart-5',
  green: 'fill-chart-4',
  blue: 'fill-chart-1',
  violet: 'fill-chart-2',
}
const FILL_OPACITY: Record<BoardFill, string> = { none: '0', tint: '0.18', solid: '1' }

/** A polyline through points in board units. */
export function BoardStrokeLine(props: {
  points: readonly number[]
  color: BoardColor
  stroke: BoardStroke
}) {
  const path = () => {
    const pairs: string[] = []
    for (let at = 0; at + 1 < props.points.length; at += 2)
      pairs.push(`${props.points[at]},${props.points[at + 1]}`)
    return pairs.join(' ')
  }
  return (
    <polyline
      class={LINE[props.color]}
      fill="none"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width={STROKE_WIDTH[props.stroke]}
      points={path()}
    />
  )
}

function arrowhead(tx: number, ty: number, fx: number, fy: number, size: number): string {
  const angle = Math.atan2(ty - fy, tx - fx)
  const wing = (turn: number) =>
    `${tx - size * Math.cos(angle + turn)},${ty - size * Math.sin(angle + turn)}`
  return `M${wing(0.5)} L${tx},${ty} L${wing(-0.5)}`
}

/** One board item, drawn in board units. */
export function BoardShape(props: { item: BoardNewItem }) {
  const box = () => props.item
  const style = () => props.item.style
  const width = () => STROKE_WIDTH[style().stroke]
  const body = <Kind extends BoardNewItem['body']['kind']>(kind: Kind) => {
    const { body: shown } = props.item
    return shown.kind === kind
      ? (shown as Extract<BoardNewItem['body'], { kind: Kind }>)
      : undefined
  }
  const line = () => {
    const shown = body('line')
    if (!shown) return undefined
    const { x, y, w, h } = box()
    const [x1, y1, x2, y2] = [
      x + shown.x1 * w,
      y + shown.y1 * h,
      x + shown.x2 * w,
      y + shown.y2 * h,
    ]
    const size = 6 + width() * 2.5
    const end = shown.arrow === 'none' ? '' : arrowhead(x2, y2, x1, y1, size)
    const start = shown.arrow === 'both' ? arrowhead(x1, y1, x2, y2, size) : ''
    return `M${x1},${y1} L${x2},${y2} ${end}${start}`
  }
  return (
    <g
      transform={
        box().rotation === 0
          ? undefined
          : `rotate(${(box().rotation * 180) / Math.PI} ${box().x + box().w / 2} ${box().y + box().h / 2})`
      }
    >
      <Switch>
        <Match when={body('pencil')}>
          {(shown) => (
            <BoardStrokeLine
              color={style().color}
              stroke={style().stroke}
              points={shown().points.map((value, at) =>
                at % 2 === 0 ? box().x + value * box().w : box().y + value * box().h
              )}
            />
          )}
        </Match>
        <Match when={body('rect')}>
          <rect
            class={[LINE[style().color], BOARD_FILL[style().color]]}
            fill-opacity={FILL_OPACITY[style().fill]}
            stroke-width={width()}
            stroke-linejoin="round"
            x={box().x}
            y={box().y}
            width={box().w}
            height={box().h}
            rx="4"
          />
        </Match>
        <Match when={body('ellipse')}>
          <ellipse
            class={[LINE[style().color], BOARD_FILL[style().color]]}
            fill-opacity={FILL_OPACITY[style().fill]}
            stroke-width={width()}
            cx={box().x + box().w / 2}
            cy={box().y + box().h / 2}
            rx={box().w / 2}
            ry={box().h / 2}
          />
        </Match>
        <Match when={body('line')}>
          <path
            class={LINE[style().color]}
            fill="none"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={width()}
            d={line()}
          />
        </Match>
        <Match when={body('text')}>
          {(shown) => (
            <text class={BOARD_FILL[style().color]} font-size={`${shown().size}`}>
              <For each={textLines(shown().text, shown().size, box().w)}>
                {(words, at) => (
                  <tspan x={box().x} y={box().y + shown().size * (1 + at() * TEXT_LINE)}>
                    <Show when={words !== ''} fallback={' '}>
                      {words}
                    </Show>
                  </tspan>
                )}
              </For>
            </text>
          )}
        </Match>
      </Switch>
    </g>
  )
}

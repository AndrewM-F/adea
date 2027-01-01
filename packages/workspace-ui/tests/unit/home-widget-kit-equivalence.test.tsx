import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { HomeRow, HomeTone, HomeUsage } from '../../src/home-widget-kit'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { RowList, Rows, ToneBar, UsageBarRow, UsageGauge, toneSummary } =
  await import('../../src/home-widget-kit')
const { homeGaugeLabel } = await import('../../src/home-settings')
const { sameWidgetItem } = await import('../../src/home-widget-row-equality')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const jsonEqual = (left: unknown, right: unknown): boolean | 'throws' => {
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return 'throws'
  }
}

const freshClone = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    for (let index = 0; index < value.length; index += 1) copy.push(freshClone(value[index]))
    return copy
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const copy: Record<string, unknown> = {}
    for (const key of Object.keys(value))
      copy[key] = freshClone((value as Record<string, unknown>)[key])
    return copy
  }
  return value
}

const sparseArray = (length: number): unknown[] => {
  const items: unknown[] = []
  items.length = length
  return items
}

const referenceToneSummary = (rows: readonly HomeRow[]) => {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const name = row.status?.split(' · ').at(-1) ?? 'Open'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts].map(([name, count]) => `${count} ${name}`).join(', ')
}

const makeToneRows = (count: number): HomeRow[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `row-${index}`,
    title: `Row ${index}`,
    tone: (['success', 'accent', 'info', 'warning', 'danger', 'neutral'] as HomeTone[])[index % 6],
  }))

const toneBarElement = () => document.querySelector<HTMLElement>('[role="img"]')!
const homeList = () => document.querySelector<HTMLElement>('[data-home-list]')!
const rowButtons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-home-row] button')]
const usageButton = () => document.querySelector<HTMLButtonElement>('button')!

const randomSource = (seed = 0x7a11ce) => {
  let state = seed
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!
  return { next, pick }
}

type Source = ReturnType<typeof randomSource>

function randomValue(source: Source, depth = 0): unknown {
  const leaf = Math.floor(source.next() * 12)
  if (depth >= 3 || leaf < 9) {
    return source.pick([
      null,
      undefined,
      0,
      -0,
      1,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '',
      'a',
      'b',
      '0',
      'null',
      true,
      false,
      () => 1,
      Symbol.for('x'),
      Symbol('x'),
    ])
  }
  if (leaf === 9)
    return Array.from({ length: Math.floor(source.next() * 5) }, () =>
      randomValue(source, depth + 1)
    )
  if (leaf === 10) {
    const items: unknown[] = []
    items.length = Math.floor(source.next() * 5)
    for (let index = 0; index < items.length; index += 1)
      items[index] = source.next() < 0.2 ? undefined : randomValue(source, depth + 1)
    return items
  }
  const record: Record<string, unknown> = {}
  const keys = ['a', 'b', '2', '1', 'c']
  const count = Math.floor(source.next() * 4)
  for (let index = 0; index < count; index += 1) {
    const key = source.pick(keys)
    if (key in record && source.next() < 0.5) continue
    record[key] = source.next() < 0.2 ? undefined : randomValue(source, depth + 1)
  }
  return record
}

test('sameWidgetItem matches JSON.stringify equality on edge values and random data', () => {
  const cases: [unknown, unknown][] = [
    [0, -0],
    [0, '0'],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [Number.NaN, Number.POSITIVE_INFINITY],
    [undefined, () => 1],
    [undefined, null],
    [Symbol('a'), Symbol('b')],
    [{ a: 1, b: undefined }, { a: 1 }],
    [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ],
    [
      ['a', undefined, () => 1],
      ['a', null, null],
    ],
    [sparseArray(2), [undefined, undefined]],
    [[1, 2], Object.assign([1, 2], { extra: true })],
    [new Date(0), new Date(0)],
    [new Date(0), new Date(1)],
    [{ toJSON: () => ({ a: 1 }) }, { a: 1 }],
    [new Number(1), 1],
    [new Map([['a', 1]]), {}],
    [{ a: { b: [1, { c: 'd' }] } }, { a: { b: [1, { c: 'd' }] } }],
    [{ a: { b: [1, { c: 'e' }] } }, { a: { b: [1, { c: 'd' }] } }],
  ]
  for (const [left, right] of cases) {
    const expected = jsonEqual(left, right)
    if (expected === 'throws') expect(() => sameWidgetItem(left, right)).toThrow()
    else expect(sameWidgetItem(left, right)).toBe(expected)
  }
  expect(() => sameWidgetItem(1n, 1n)).toThrow()
  expect(() => sameWidgetItem({ a: 1n }, { a: 1n })).toThrow()

  const source = randomSource()
  for (let iteration = 0; iteration < 2500; iteration += 1) {
    const left = randomValue(source)
    const right =
      source.next() < 0.35
        ? left
        : source.next() < 0.5 && left !== null && typeof left === 'object'
          ? freshClone(left)
          : randomValue(source)
    const expected = jsonEqual(left, right)
    if (expected === 'throws') expect(() => sameWidgetItem(left, right)).toThrow()
    else expect(sameWidgetItem(left, right)).toBe(expected)
  }

  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(() => sameWidgetItem(cyclic, cyclic)).toThrow()
})

test('toneSummary keeps each status last segment and insertion order', () => {
  const rows: HomeRow[] = [
    { id: '1', title: 'one', status: 'Checks passed · Running' },
    { id: '2', title: 'two' },
    { id: '3', title: 'three', status: 'Open' },
    { id: '4', title: 'four', status: 'Checks passed · ' },
    { id: '5', title: 'five', status: '' },
    { id: '6', title: 'six', status: 'a · b · c' },
    { id: '7', title: 'seven', status: 'x · Running' },
    { id: '8', title: 'eight', status: null as unknown as string },
  ]
  expect(toneSummary([])).toBe('')
  expect(toneSummary(rows)).toBe(referenceToneSummary(rows))
  expect(toneSummary(rows)).toBe('2 Running, 3 Open, 2 , 1 c')
})

const referenceTones = (rows: readonly HomeRow[], maxSegments = 40): HomeTone[] => {
  const share = Math.min(1, maxSegments / rows.length)
  const order: HomeTone[] = ['success', 'accent', 'info', 'warning', 'danger', 'neutral']
  return order.flatMap((tone) => {
    const count = rows.filter((row) => (row.tone ?? 'neutral') === tone).length
    return Array.from({ length: Math.ceil(count * share) }, () => tone)
  })
}

test('ToneBar draws the same segments from one scan and keeps them across an equal refresh', () => {
  const [rows, setRows] = createSignal<readonly HomeRow[]>([])
  dispose = render(() => <ToneBar rows={rows()} label="status" />, document.body)
  flush()
  const bar = toneBarElement
  const segments = () =>
    [...bar().querySelectorAll<HTMLElement>('span')].map(
      (span) => span.className.match(/bg-[a-z-]+/)?.[0] ?? ''
    )
  const toneClass: Record<HomeTone, string> = {
    accent: 'bg-primary',
    success: 'bg-success',
    warning: 'bg-warning',
    danger: 'bg-destructive',
    info: 'bg-info',
    neutral: 'bg-muted-foreground',
  }
  expect(bar().getAttribute('aria-label')).toBe('status')
  expect(bar().classList.contains('gap-0.5')).toBe(true)
  expect(segments()).toEqual([])

  const small = [
    ...makeToneRows(6),
    { id: 'unknown', title: 'unknown', tone: 'other' as unknown as HomeTone },
    { id: 'default', title: 'default' },
  ]
  setRows(small)
  flush()
  expect(segments()).toEqual(referenceTones(small).map((tone) => toneClass[tone]))
  expect(bar().classList.contains('gap-0.5')).toBe(true)

  const before = [...bar().querySelectorAll('span')]
  setRows(small.map((row) => ({ ...row })))
  flush()
  const after = [...bar().querySelectorAll('span')]
  expect(after).toHaveLength(before.length)
  expect(after.every((span, index) => span === before[index])).toBe(true)

  const large = makeToneRows(95)
  setRows(large)
  flush()
  expect(segments()).toEqual(referenceTones(large).map((tone) => toneClass[tone]))
  expect(bar().classList.contains('gap-px')).toBe(true)
  expect(bar().getAttribute('aria-label')).toBe('status')
})

test('RowList keeps rows, order, duplicate keys, visibility and children across refreshes and updates', () => {
  type Item = { id: string; title: string; detail?: string }
  const [items, setItems] = createSignal<readonly Item[]>(
    Array.from({ length: 30 }, (_, index) => ({
      id: index === 2 ? 'item-0' : `item-${index}`,
      title: `Title ${index}`,
      detail: `detail ${index}`,
    }))
  )
  const [visible, setVisible] = createSignal(3)
  dispose = render(
    () => (
      <RowList items={items()} visible={visible()} gap="tight" rowKey={(item) => item.id}>
        {(item) => (
          <span data-item-title data-detail={item().detail}>
            {item().title}
          </span>
        )}
      </RowList>
    ),
    document.body
  )
  flush()
  const list = homeList
  const rowElements = () => [...list().querySelectorAll<HTMLElement>('[data-home-row]')]
  const titles = () =>
    rowElements().map((row) => row.querySelector('[data-item-title]')?.textContent)
  expect(rowElements()).toHaveLength(24)
  expect(titles()[0]).toBe('Title 0')
  expect(titles()[23]).toBe('Title 23')
  expect(list().classList.contains('gap-1')).toBe(true)
  expect(rowElements()[2]!.getAttribute('aria-hidden')).toBeNull()
  expect(rowElements()[2]!.classList.contains('invisible')).toBe(false)
  expect(rowElements()[3]!.getAttribute('aria-hidden')).toBe('true')
  expect(rowElements()[3]!.classList.contains('invisible')).toBe(true)

  const before = rowElements()
  const beforeTitles = titles()
  // Fresh equal values (including the two duplicate keys at slots 0 and 28) must reuse every row.
  setItems(
    Array.from({ length: 30 }, (_, index) => ({
      id: index === 2 ? 'item-0' : `item-${index}`,
      title: `Title ${index}`,
      detail: `detail ${index}`,
    }))
  )
  flush()
  const after = rowElements()
  expect(after.every((row, index) => row === before[index])).toBe(true)
  expect(titles()).toEqual(beforeTitles)

  // A slot's changed value updates in place without replacing its row.
  const changed = items().map((item, index) =>
    index === 1 ? { ...item, title: 'Title 1 changed', detail: 'changed' } : item
  )
  setItems(changed)
  flush()
  expect(rowElements()[1]).toBe(before[1])
  expect(titles()[1]).toBe('Title 1 changed')
  expect(rowElements()[1]!.querySelector('[data-item-title]')?.getAttribute('data-detail')).toBe(
    'changed'
  )

  // Reordering keeps the row node belonging to each key.
  const byKey = new Map(rowElements().map((row) => [row.querySelector('span')!.textContent, row]))
  const swapped = items().slice(0, 4).toReversed().concat(items().slice(4))
  setItems(swapped)
  flush()
  expect(titles().slice(0, 4)).toEqual(['Title 3', 'Title 2', 'Title 1 changed', 'Title 0'])
  expect(rowElements()[0]).toBe(byKey.get('Title 3'))
  expect(rowElements()[2]).toBe(byKey.get('Title 1 changed'))

  // Visibility updates keep ARIA and layout in step.
  setVisible(1)
  flush()
  expect(rowElements()[0]!.getAttribute('aria-hidden')).toBeNull()
  expect(rowElements()[1]!.getAttribute('aria-hidden')).toBe('true')
  expect(rowElements()[1]!.classList.contains('invisible')).toBe(true)

  // Removing down to zero items leaves an empty list, without stale rows.
  setItems([])
  flush()
  expect(rowElements()).toHaveLength(0)
})

test('Rows keeps status, review, action and focus across updates and shows its empty state', () => {
  const [rows, setRows] = createSignal<readonly HomeRow[]>([
    {
      id: 'a',
      title: 'Alpha',
      detail: 'detail a',
      status: 'Checks passed · Running',
      tone: 'success',
      live: true,
      reference: '!1',
      meta: '2m',
      review: true,
    },
    {
      id: 'b',
      title: 'Beta',
      detail: 'detail b',
      status: 'Checks passed · Waiting for review',
      tone: 'warning',
      reference: '!2',
      meta: '5m',
    },
    { id: 'c', title: 'Gamma', detail: 'detail c', tone: 'neutral' },
    { id: 'd', title: 'Delta', detail: 'detail d', tone: 'accent' },
  ])
  const opened: string[] = []
  const [visible, setVisible] = createSignal(2)
  dispose = render(
    () => (
      <Rows
        rows={rows()}
        visible={visible()}
        empty="No open rows"
        onOpen={(id) => opened.push(id)}
      />
    ),
    document.body
  )
  flush()
  const buttons = rowButtons
  expect(buttons()).toHaveLength(4)
  expect(buttons()[0]!.textContent).toContain('Alpha')
  expect(buttons()[0]!.textContent).toContain('!1')
  expect(buttons()[0]!.textContent).toContain('detail a')
  expect(buttons()[0]!.textContent).toContain('Checks passed · Running')
  expect(buttons()[0]!.textContent).toContain('2m')
  expect(buttons()[0]!.querySelector('[aria-label="Review requested"]')).not.toBeNull()
  expect(buttons()[1]!.querySelector('[aria-label="Review requested"]')).toBeNull()
  expect(buttons()[0]!.querySelector('.animate-ping')).not.toBeNull()
  expect(buttons()[1]!.querySelector('.animate-ping')).toBeNull()
  const secondRow = document.querySelectorAll<HTMLElement>('[data-home-row]')[1]!
  expect(secondRow.getAttribute('aria-hidden')).toBeNull()
  expect(
    document.querySelectorAll<HTMLElement>('[data-home-row]')[2]!.getAttribute('aria-hidden')
  ).toBe('true')

  buttons()[0]!.focus()
  buttons()[0]!.click()
  expect(opened).toEqual(['a'])
  expect(document.activeElement).toBe(buttons()[0])

  const firstRow = document.querySelector<HTMLElement>('[data-home-row]')!
  const firstButton = buttons()[0]!
  setRows(
    rows().map((row, index) =>
      index === 0
        ? {
            ...row,
            title: 'Alpha updated',
            status: 'Checks passed · Failed',
            tone: 'danger',
            live: false,
            meta: '9m',
            review: false,
          }
        : { ...row }
    )
  )
  flush()
  expect(document.querySelector<HTMLElement>('[data-home-row]')).toBe(firstRow)
  expect(buttons()[0]).toBe(firstButton)
  expect(document.activeElement).toBe(firstButton)
  expect(firstButton.textContent).toContain('Alpha updated')
  expect(firstButton.textContent).toContain('Checks passed · Failed')
  expect(firstButton.textContent).toContain('9m')
  expect(firstButton.querySelector('[aria-label="Review requested"]')).toBeNull()
  expect(firstButton.querySelector('.animate-ping')).toBeNull()

  setVisible(4)
  flush()
  expect(
    document.querySelectorAll<HTMLElement>('[data-home-row]')[2]!.getAttribute('aria-hidden')
  ).toBeNull()

  setRows([])
  flush()
  expect(document.body.textContent).toContain('No open rows')
})

test('UsageGauge and UsageBarRow update fields without re-parsing unchanged labels', () => {
  const [usage, setUsage] = createSignal<HomeUsage>({
    id: 'usage-1',
    label: 'Claude Max · 5-hour',
    kind: 'subscription',
    family: 'claude',
    percentLeft: 62.4,
    resets: 'in 2 hours',
  })
  const opened: string[] = []
  dispose = render(
    () => (
      <div>
        <UsageGauge usage={usage()} onOpen={() => opened.push(usage().id)} />
        <UsageBarRow {...usage()} />
      </div>
    ),
    document.body
  )
  flush()
  const button = usageButton
  const gaugeText = () => button().textContent
  const value = 62
  const short = homeGaugeLabel('Claude Max · 5-hour')
  expect(gaugeText()).toContain(`${value}%`)
  expect(gaugeText()).toContain(short)
  expect(document.querySelector('[title="Claude Max · 5-hour · in 2 hours"]')).not.toBeNull()
  const meter = document.querySelector<HTMLElement>('[aria-valuetext]')!
  expect(meter.getAttribute('aria-valuetext')).toBe('62% left, in 2 hours')
  expect(document.body.textContent).toContain('Claude Max · 5-hour')
  expect(document.body.textContent).toContain('62%')
  expect(document.body.textContent).toContain('in 2 hours')

  button().focus()
  button().click()
  expect(opened).toEqual(['usage-1'])
  const gaugeNode = button()

  // A percent-only update keeps the same button and label text, updating the value and a11y text.
  setUsage({ ...usage(), percentLeft: 88 })
  flush()
  expect(button()).toBe(gaugeNode)
  expect(gaugeText()).toContain('88%')
  expect(gaugeText()).toContain(short)
  expect(meter.getAttribute('aria-valuetext')).toBe('88% left, in 2 hours')

  // Label, balance/reset and bar fallback updates propagate.
  setUsage({
    ...usage(),
    label: 'ChatGPT Plus · weekly',
    kind: 'api_credits',
    percentLeft: 150,
    balanceLabel: '$42.50',
    resets: '',
  })
  flush()
  expect(gaugeText()).toContain(homeGaugeLabel('ChatGPT Plus · weekly'))
  expect(gaugeText()).toContain('100%')
  expect(document.querySelector('[title="ChatGPT Plus · weekly · $42.50"]')).not.toBeNull()
  expect(meter.getAttribute('aria-valuetext')).toBe('$42.50 left (100%)')
  expect(document.body.textContent).toContain('$42.50')

  setUsage({
    id: 'usage-2',
    label: 'OpenCode Go · month',
    percentLeft: undefined,
    balanceLabel: '$12.50',
    resets: 'in 3 days',
  })
  flush()
  expect(gaugeText()).toContain('$12.50')
  expect(gaugeText()).toContain(homeGaugeLabel('OpenCode Go · month'))
  expect(
    document.querySelector('[title="OpenCode Go · month · $12.50 · in 3 days"]')
  ).not.toBeNull()
  expect(document.body.textContent).toContain('$12.50')
  expect(document.body.textContent).toContain('in 3 days')
  expect(document.querySelector('[aria-valuetext]')).toBeNull()
})

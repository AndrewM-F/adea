import type { BoardItem } from '@adea-ai/types/roam/canvas'
import { RoamError } from '@adea-ai/types/roam/core'
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RoamSharedContent } = await import('../../src/roam/shared-content')
const { BoardView } = await import('../../src/roam/board-view')
const { WidgetView } = await import('../../src/roam/widget-view')
const { PortPreviews, previewUrl } = await import('../../src/roam/port-previews')
const { fakeRoam } = await import('./roam-visual-fake')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const show = async (view: Parameters<typeof render>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(view, root)
  await promisesSettled()
}
const text = () => document.body.textContent ?? ''
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (one) => (one.getAttribute('aria-label') ?? one.textContent?.trim()) === name
  )
const item = (id: string, words: string): BoardItem => ({
  id,
  z: 1,
  x: 0,
  y: 0,
  w: 200,
  h: 26,
  rotation: 0,
  style: { color: 'ink', stroke: 'medium', fill: 'none' },
  body: { kind: 'text', text: words, size: 20 },
  author: { kind: 'person', person: 'me' },
})

const board = (fake: ReturnType<typeof fakeRoam>, agentRuns = false) => (
  <BoardView
    roam={fake.roam as never}
    workspace="w"
    board="b"
    name="Plan"
    person="me"
    agentRuns={agentRuns}
  />
)
const access = (live: boolean, draw: boolean, clear: boolean) => ({
  kind: 'access',
  live,
  draw,
  clear,
})
const items = (...put: BoardItem[]) => ({ kind: 'items', reset: true, put, gone: [], more: false })

test('a board lists its items, and an editor adds, erases and undoes', async () => {
  const fake = fakeRoam({
    'canvas.add': (input: { items: BoardItem[] }) => input.items.map(({ id }) => id),
    'canvas.erase': (input: { items: string[] }) => input.items,
    'canvas.restore': (input: { items: string[] }) => input.items,
  })
  await show(() => board(fake))
  fake.push('canvas.watchBoard', access(true, true, false))
  fake.push('canvas.watchBoard', items(item('a', 'Ship it')))
  await promisesSettled()
  button('Show as a list')!.click()
  await promisesSettled()
  expect(text()).toContain('Ship it')
  expect(text()).toContain('You')
  expect(button('Clear')).toBeUndefined()

  button('Erase Ship it')!.click()
  await promisesSettled()
  expect(fake.made('canvas.erase')).toEqual([{ workspace: 'w', board: 'b', items: ['a'] }])
  button('Undo')!.click()
  await promisesSettled()
  expect(fake.made('canvas.restore')).toEqual([{ workspace: 'w', board: 'b', items: ['a'] }])

  const words = document.querySelector<HTMLInputElement>('[aria-label="Text to add"]')!
  words.value = 'Next'
  words.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  button('Add')!.focus()
  button('Add')!.click()
  await promisesSettled()
  expect(document.activeElement).toBe(words)
  expect(fake.made('canvas.add')).toMatchObject([{ items: [{ body: { text: 'Next' } }] }])
})

test('a viewer sees the board and no tool, and lost access takes it away', async () => {
  const fake = fakeRoam()
  await show(() => board(fake))
  fake.push('canvas.watchBoard', access(true, false, false))
  fake.push('canvas.watchBoard', items(item('a', 'Ship it')))
  await promisesSettled()
  expect(text()).toContain('View only')
  expect(button('Undo')).toBeUndefined()
  expect(document.querySelector('[aria-label="Note to the agent"]')).toBeNull()
  fake.push('canvas.watchBoard', access(false, false, false))
  await promisesSettled()
  expect(text()).toContain('Reconnecting')
  fake.end('canvas.watchBoard', new RoamError('forbidden'))
  await promisesSettled()
  expect(text()).toContain('no longer shared with you')
  expect(document.querySelector('text')).toBeNull()
})

test('clearing asks first, and a refusal says what happened', async () => {
  const fake = fakeRoam({
    'canvas.clear': () => {
      throw new RoamError('forbidden')
    },
  })
  await show(() => board(fake, true))
  fake.push('canvas.watchBoard', access(true, true, true))
  fake.push('canvas.watchBoard', items(item('a', 'Ship it')))
  await promisesSettled()
  expect(document.querySelector('[aria-label="Note to the agent"]')).not.toBeNull()
  button('Clear')!.click()
  await until(() => !!button('Clear the board'), 'the question')
  expect(fake.made('canvas.clear')).toEqual([])
  button('Clear the board')!.click()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(recordedTitles()[0]).toStartWith('The board was not cleared.')
})

test('a board that ended can no longer be cleared', async () => {
  for (const error of [new RoamError('forbidden'), undefined]) {
    const fake = fakeRoam()
    await show(() => board(fake))
    fake.push('canvas.watchBoard', access(true, true, true))
    fake.push('canvas.watchBoard', items(item('a', 'Ship it')))
    await promisesSettled()
    expect((button('Clear') as HTMLButtonElement).disabled).toBe(false)
    fake.end('canvas.watchBoard', error)
    await promisesSettled()
    expect((button('Clear') as HTMLButtonElement).disabled).toBe(true)
    dispose?.()
    dispose = undefined
    document.body.innerHTML = ''
  }
})

// What a page of the version ADEA knows holds.
const PAGE = '<script>const channel = "pi.html-widgets";"__piWidgetState";"state-module"</script>'

test('a widget runs only when asked, and a newer version waits to be run', async () => {
  const fake = fakeRoam({ 'widgets.page': () => ({ version: 1, html: PAGE }) })
  await show(() => (
    <WidgetView roam={fake.roam as never} workspace="w" widget="x" name="Chart" agentRuns={false} />
  ))
  fake.push('widgets.watchWidget', { kind: 'access', live: true, write: true })
  fake.push('widgets.watchWidget', newest(1))
  await promisesSettled()
  expect(document.querySelector('iframe')).toBeNull()
  expect(fake.made('widgets.page')).toEqual([])
  button('Run widget')!.focus()
  button('Run widget')!.click()
  await promisesSettled()
  const frame = document.querySelector('iframe')!
  // The button is gone: the keyboard goes on from the widget that took its place.
  expect(document.activeElement!.contains(frame)).toBe(true)
  expect(document.activeElement).not.toBe(document.body)
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(fake.made('widgets.page')).toMatchObject([{ version: 1 }])

  fake.push('widgets.watchWidget', newest(2))
  await promisesSettled()
  expect(document.querySelector('iframe')).toBe(frame)
  expect(fake.made('widgets.page')).toHaveLength(1)
  button('Run the new version')!.click()
  await promisesSettled()
  expect(fake.made('widgets.page')).toMatchObject([{ version: 1 }, { version: 2 }])
  expect(fake.made('widgets.closed')).toHaveLength(1)

  button('Previous version')!.click()
  await promisesSettled()
  expect(text()).toContain('Version 1 of 2')
  expect(document.querySelector('iframe')).toBeNull()

  fake.end('widgets.watchWidget', new RoamError('forbidden'))
  await promisesSettled()
  expect(text()).toContain('no longer shared with you')
})

const newest = (version: number) => ({ kind: 'newest', newest: { version, writtenAt: 0 } })
const machine = (more: object = {}) => ({
  kind: 'machine',
  machine: 'm',
  name: 'Build box',
  use: true,
  stale: false,
  status: { kind: 'ready' },
  forwards: [],
  ...more,
})
const preview = (more: object = {}) => ({
  forward: 'f',
  port: 5173,
  name: '',
  public: false,
  opened: { kind: 'person', person: 'me' },
  url: 'https://preview.example/',
  publicUrl: null,
  ...more,
})

test('previews open private, and one made public elsewhere can be taken back', async () => {
  const fake = fakeRoam({ 'ports.open': () => preview() })
  const opened: string[] = []
  await show(() => (
    <PortPreviews
      roam={fake.roam as never}
      workspace="w"
      openPreview={(url) => void opened.push(url)}
    />
  ))
  fake.push('ports.watchPorts', { kind: 'access', live: true, ports: 'p', manage: true })
  fake.push('ports.watchPorts', machine())
  await promisesSettled()
  expect(text()).toContain('No previews are open')
  const port = document.querySelector<HTMLInputElement>('[aria-label="Port"]')!
  const type = async (value: string) => {
    port.value = value
    port.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
  }
  await type('70000')
  expect(button('Open private preview')!.disabled).toBe(true)
  await type('5173')
  button('Open private preview')!.focus()
  button('Open private preview')!.click()
  await promisesSettled()
  // The button is off again, and the keyboard is back where a port is typed.
  expect(document.activeElement).toBe(port)
  expect(fake.made('ports.open')).toEqual([
    { workspace: 'w', ports: 'p', machine: 'm', port: 5173 },
  ])

  fake.push('ports.watchPorts', machine({ forwards: [preview({ public: true })] }))
  await promisesSettled()
  expect(text()).toContain('Public')
  button('Open the preview of port 5173')!.click()
  expect(opened).toEqual(['https://preview.example/'])
  button('Make private, port 5173')!.click()
  await promisesSettled()
  expect(fake.made('ports.makePrivate')).toMatchObject([{ forward: 'f' }])
  button('Close the preview of port 5173')!.click()
  await promisesSettled()
  expect(fake.made('ports.close')).toMatchObject([{ forward: 'f' }])
})

test('without the right to manage there is a list and no controls, and stale is said', async () => {
  const fake = fakeRoam()
  await show(() => <PortPreviews roam={fake.roam as never} workspace="w" openPreview={() => {}} />)
  fake.push('ports.watchPorts', { kind: 'access', live: false, ports: 'p', manage: false })
  fake.push('ports.watchPorts', machine({ stale: true, forwards: [preview()] }))
  await promisesSettled()
  expect(text()).toContain('Reconnecting')
  expect(button('Close the preview of port 5173')).toBeUndefined()
  expect(document.querySelector('[aria-label="Port"]')).toBeNull()
  const open = button('Open the preview of port 5173')!
  expect(open.disabled || open.getAttribute('aria-disabled') === 'true').toBe(true)
  const signedOut = { namespace: 'pi.radius', key: 'forwardsSignedOut' }
  const status = { kind: 'unavailable', problem: { message: signedOut, details: '' } }
  fake.push('ports.watchPorts', machine({ status }))
  await promisesSettled()
  expect(text()).toContain('signed in to Radius')
})

test('only web addresses are opened', () => {
  expect(previewUrl(preview({ url: 'javascript:alert(1)' }) as never)).toBeUndefined()
  expect(previewUrl(preview({ url: null }) as never)).toBeUndefined()
  expect(previewUrl(preview() as never)).toBe('https://preview.example/')
})

test('the panel lists boards, makes one and goes back', async () => {
  const fake = fakeRoam({ 'canvas.create': () => ({ board: 'new' }) })
  await show(() => (
    <RoamSharedContent
      roam={fake.roam as never}
      workspace="w"
      person="me"
      agentRuns={false}
      openPreview={() => {}}
    />
  ))
  fake.push('canvas.watchBoards', [{ board: 'b', name: 'Board', from: null }])
  await promisesSettled()
  button('New board')!.focus()
  button('New board')!.click()
  await promisesSettled()
  expect(fake.made('canvas.create')).toEqual([{ workspace: 'w', name: 'Board 2' }])
  expect(fake.watching('canvas.watchBoard')).toBe(true)
  expect(document.activeElement).not.toBe(document.body)
  button('Back')!.focus()
  button('Back')!.click()
  await promisesSettled()
  expect(fake.watching('canvas.watchBoard')).toBe(false)
  expect(text()).toContain('Board')
  expect(document.activeElement).not.toBe(document.body)
})

/** Presses, moves and lets go on the board, in its own units. */
const surface = () => {
  const svg = document.querySelector<SVGSVGElement>('svg[role="group"]')!
  svg.setPointerCapture = () => {}
  return async (type: 'down' | 'move' | 'up' | 'cancel', x: number, y: number) => {
    const event = new Event(`pointer${type}`, { bubbles: true })
    svg.dispatchEvent(Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y }))
    await promisesSettled()
  }
}
const bo = { kind: 'person', person: 'bo' }
const viewer = (tab: string, by: object) => ({
  tab,
  by,
  name: 'Bo',
  viewport: { x: 0, y: 0, w: 1, h: 1 },
  cursor: null,
  since: 0,
})
const openBoard = async (fake: ReturnType<typeof fakeRoam>, ...put: BoardItem[]) => {
  await show(() => board(fake, true))
  fake.push('canvas.watchBoard', access(true, true, true))
  fake.push('canvas.watchBoard', items(...put))
  fake.push('canvas.watchBoard', { kind: 'here', here: [viewer('t', bo)] })
  await promisesSettled()
}
const places = () =>
  [...document.querySelectorAll('svg[role="group"] text')].map((one) => one.outerHTML)
const drawn = () => document.querySelectorAll('svg[role="group"] g[opacity]').length
const second = () => places().find((one) => one.includes('Second'))
const field = () => document.querySelector<HTMLTextAreaElement>('[aria-label="Text on the board"]')

test('a board that comes back says who is here again and drops what was half drawn', async () => {
  const fake = fakeRoam()
  await openBoard(fake)
  const style = { color: 'red', stroke: 'thin', fill: 'none' }
  const sketch = { kind: 'stroke', item: 's', style, points: [0, 0, 9, 9] }
  fake.push('canvas.watchBoard', { kind: 'motion', motion: { ...sketch, who: bo } })
  await promisesSettled()
  expect(drawn()).toBe(1)
  const before = fake.made('canvas.look').length
  fake.push('canvas.watchBoard', access(true, true, true))
  fake.push('canvas.watchBoard', items())
  await promisesSettled()
  expect(fake.made('canvas.look').length).toBeGreaterThan(before)
  expect(drawn()).toBe(0)
})

test('a drag given up is taken back for the others too', async () => {
  const fake = fakeRoam()
  await openBoard(fake, { ...item('a', ''), body: { kind: 'rect' } })
  const pointer = surface()
  await pointer('down', 10, 10)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await pointer('move', 60, 10)
  await pointer('up', 10, 10)
  await pointer('down', 10, 10)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await pointer('move', 80, 10)
  await pointer('cancel', 80, 10)
  const told = fake.made('canvas.sketch').map(({ sketch }) => sketch as { placements: object[] })
  expect(told.map(({ placements }) => placements[0])).toMatchObject([
    { x: 50 },
    { x: 0 },
    { x: 70 },
    { x: 0 },
  ])

  button('Rectangle')!.click()
  await promisesSettled()
  await pointer('down', 0, 0)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await pointer('move', 60, 60)
  await pointer('move', 1, 1)
  await pointer('up', 1, 1)
  expect(fake.made('canvas.sketch').at(-1)).toMatchObject({ sketch: { kind: 'cancel' } })
})

test('what someone dragged goes back to its place when they leave', async () => {
  const fake = fakeRoam()
  await openBoard(fake, item('a', 'Ship it'))
  const still = places()
  const placements = [{ item: 'a', x: 500, y: 0, w: 200, h: 26, rotation: 0 }]
  fake.push('canvas.watchBoard', {
    kind: 'motion',
    motion: { kind: 'transform', placements, who: bo },
  })
  await promisesSettled()
  expect(places()).not.toEqual(still)
  fake.push('canvas.watchBoard', { kind: 'here', here: [] })
  await promisesSettled()
  expect(places()).toEqual(still)
})

test('an item selected while another one is being moved stays where it is', async () => {
  const fake = fakeRoam({ 'canvas.change': () => new Promise(() => {}) })
  await openBoard(fake, item('a', 'First'), { ...item('b', 'Second'), y: 300 })
  const still = second()
  const pointer = surface()
  await pointer('down', 10, 10)
  await pointer('move', 110, 10)
  await pointer('up', 110, 10)
  await pointer('down', 10, 310)
  expect(second()).toBe(still)
})

test('text that Roam did not take stays in its field', async () => {
  const fake = fakeRoam({
    'canvas.add': () => {
      throw new RoamError('unavailable')
    },
    'canvas.change': () => {
      throw new RoamError('unavailable')
    },
  })
  await openBoard(fake, item('a', 'Ship it'))
  const pointer = surface()
  const write = async (words: string) => {
    field()!.value = words
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
    field()!.dispatchEvent(new Event('blur'))
    await promisesSettled()
  }
  button('Text')!.click()
  await promisesSettled()
  await pointer('down', 300, 300)
  await pointer('up', 300, 300)
  await write('A long thought')
  expect(field()?.value).toBe('A long thought')

  button('Show as a list')!.click()
  await promisesSettled()
  const words = document.querySelector<HTMLInputElement>('[aria-label="Text to add"]')!
  words.value = 'Next'
  words.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  words.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await promisesSettled()
  expect(words.value).toBe('Next')
})

test('an undo that failed can be tried again', async () => {
  let away = true
  const fake = fakeRoam({
    'canvas.erase': (input: { items: string[] }) => input.items,
    'canvas.restore': (input: { items: string[] }) => {
      if (away) throw new RoamError('unavailable')
      return input.items
    },
  })
  await openBoard(fake, item('a', 'Ship it'))
  button('Show as a list')!.click()
  await promisesSettled()
  button('Erase Ship it')!.click()
  await promisesSettled()
  button('Undo')!.click()
  await promisesSettled()
  away = false
  button('Undo')!.click()
  await promisesSettled()
  expect(fake.made('canvas.restore')).toHaveLength(2)
})

test('a board sent again after no answer is the same request', async () => {
  const fake = fakeRoam({
    'canvas.send': () => {
      throw new RoamError('unavailable')
    },
  })
  await openBoard(fake, item('a', 'Ship it'))
  const note = document.querySelector<HTMLInputElement>('[aria-label="Note to the agent"]')!
  const send = async (words: string) => {
    note.value = words
    note.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
    note.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await promisesSettled()
  }
  await send('Check this')
  await send('Check this')
  await send('Check that')
  const [first, again, third] = fake.made('canvas.send').map(({ requestId }) => requestId)
  expect(again).toBe(first)
  expect(third).not.toBe(first)
})

test('a widget started again still hears of the shared state', async () => {
  const fake = fakeRoam({ 'widgets.page': () => ({ version: 1, html: PAGE }) })
  await show(() => (
    <WidgetView roam={fake.roam as never} workspace="w" widget="x" name="Chart" agentRuns={false} />
  ))
  fake.push('widgets.watchWidget', newest(1))
  await promisesSettled()
  button('Run widget')!.click()
  await promisesSettled()
  button('Start again')!.click()
  await promisesSettled()
  const holder = document.querySelector('iframe')!.contentWindow!
  const posted: { kind?: string }[] = []
  holder.postMessage = ((message: object) => void posted.push(message)) as never
  const say = (data: object) =>
    window.dispatchEvent(new MessageEvent('message', { data, source: holder as never }))
  say({ kind: 'adea.widget-holder-ready' })
  say({ channel: 'pi.html-widgets', kind: 'ready' })
  fake.push('widgets.watchWidget', { kind: 'state', state: { value: { n: 1 }, revision: 1 } })
  await promisesSettled()
  expect(posted.map(({ kind }) => kind)).toContain('state')
})

test('a machine that went away during a lost connection leaves the previews', async () => {
  const fake = fakeRoam()
  await show(() => <PortPreviews roam={fake.roam as never} workspace="w" openPreview={() => {}} />)
  const may = { kind: 'access', live: true, ports: 'p', manage: true }
  fake.push('ports.watchPorts', { ...may, reset: true })
  fake.push('ports.watchPorts', machine())
  fake.push('ports.watchPorts', machine({ machine: 'n', name: 'Old box' }))
  await promisesSettled()
  expect(text()).toContain('Old box')
  // The same rights told again are no new start.
  fake.push('ports.watchPorts', may)
  fake.push('ports.watchPorts', may)
  await promisesSettled()
  expect(text()).toContain('Old box')
  // The watch starts over, with other rights by now: only what is there is told again.
  fake.push('ports.watchPorts', { ...may, manage: false, reset: true })
  fake.push('ports.watchPorts', machine())
  await promisesSettled()
  expect(text()).toContain('Build box')
  expect(text()).not.toContain('Old box')
})

test('a list that could not be read is not called empty', async () => {
  const fake = fakeRoam()
  await show(() => (
    <RoamSharedContent
      roam={fake.roam as never}
      workspace="w"
      person="me"
      agentRuns={false}
      openPreview={() => {}}
    />
  ))
  fake.end('canvas.watchBoards', new RoamError('forbidden'))
  await promisesSettled()
  expect(text()).not.toContain('No boards yet')
  expect(text()).toContain("Boards aren't shared with you")
})

const pressDelete = async (on: Element) => {
  on.dispatchEvent(
    Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Delete' })
  )
  await promisesSettled()
}

test('wiping more items than one call may hold erases them all, in calls that fit', async () => {
  const fake = fakeRoam({ 'canvas.erase': (input: { items: string[] }) => input.items })
  const many = Array.from({ length: 501 }, (_, index) => item(`i${index}`, 'x'))
  await openBoard(fake, ...many)
  button('Eraser')!.click()
  await promisesSettled()
  // They lie on one another, so each move wipes the topmost one left.
  const svg = document.querySelector<SVGSVGElement>('svg[role="group"]')!
  svg.setPointerCapture = () => {}
  const pointer = (type: 'down' | 'move' | 'up') =>
    svg.dispatchEvent(
      Object.assign(new Event(`pointer${type}`, { bubbles: true }), {
        button: 0,
        pointerId: 1,
        clientX: 10,
        clientY: 10,
      })
    )
  pointer('down')
  for (let wiped = 1; wiped < many.length; wiped += 1) pointer('move')
  pointer('up')
  await promisesSettled()

  const calls = fake.made('canvas.erase') as { items: string[] }[]
  expect(calls.map((call) => call.items.length)).toEqual([500, 1])
  expect(calls.flatMap((call) => call.items).toSorted()).toEqual(
    many.map(({ id }) => id).toSorted()
  )
})

test('the keys work while the focus is on the region around the board, not on a control', async () => {
  const fake = fakeRoam({ 'canvas.erase': () => null })
  await openBoard(fake, item('a', 'First'))
  const pointer = surface()
  await pointer('down', 10, 10)
  await pointer('up', 10, 10)
  await pressDelete(document.querySelector('button')!)
  expect(fake.made('canvas.erase')).toEqual([])
  // The app's main region has the focus after a press inside it.
  await pressDelete(document.querySelector('svg[role="group"]')!.parentElement!)
  expect(fake.made('canvas.erase')).toEqual([{ workspace: 'w', board: 'b', items: ['a'] }])
})

const keyOn = async (target: Element, key: string) => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await promisesSettled()
}

test('the keyboard selects, moves and draws on the board', async () => {
  const fake = fakeRoam({
    'canvas.change': (input: { changes: { item: string }[] }) => input.changes.map((c) => c.item),
    'canvas.add': (input: { items: BoardItem[] }) => input.items.map(({ id }) => id),
  })
  await show(() => board(fake))
  fake.push('canvas.watchBoard', access(true, true, false))
  fake.push('canvas.watchBoard', items(item('a', 'Ship it')))
  await promisesSettled()
  const canvas = document.querySelector<SVGSVGElement>('svg[role="group"]')!
  const seen = canvas.getAttribute('viewBox')

  button('Show as a list')!.click()
  await promisesSettled()
  expect(document.querySelector('[role=list] > [role=listitem]')?.textContent).toContain('Ship it')
  button('Select Ship it on the board')!.click()
  await promisesSettled()
  expect(document.activeElement).toBe(canvas)
  expect(canvas.getAttribute('aria-label')).toContain('Ship it selected')
  await keyOn(canvas, 'ArrowRight')
  expect(fake.made('canvas.change')).toMatchObject([{ changes: [{ item: 'a', x: 10 }] }])

  let outside = 0
  document.body.addEventListener('keydown', () => (outside += 1), { once: true })
  await keyOn(canvas, 'Escape')
  expect(outside).toBe(0)
  await keyOn(canvas, 'ArrowRight')
  expect(fake.made('canvas.change')).toHaveLength(1)
  expect(canvas.getAttribute('viewBox')).not.toBe(seen)

  button('Rectangle')!.click()
  await promisesSettled()
  canvas.focus()
  await keyOn(canvas, 'Enter')
  expect(fake.made('canvas.add')).toMatchObject([{ items: [{ body: { kind: 'rect' } }] }])

  button('Text')!.click()
  await promisesSettled()
  await keyOn(canvas, 'Enter')
  const words = document.querySelector('[aria-label="Text on the board"]')!
  expect(document.activeElement).toBe(words)
  await keyOn(words, 'Escape')
  expect(document.activeElement).toBe(canvas)
})

const planBoard = () => ({ board: 'b', name: 'Plan', from: null })

test('a preview and a board keep the focus when Roam sends the list again', async () => {
  const fake = fakeRoam()
  await show(() => (
    <>
      <PortPreviews roam={fake.roam as never} workspace="w" openPreview={() => {}} />
      <RoamSharedContent
        roam={fake.roam as never}
        workspace="w"
        person="me"
        agentRuns={false}
        openPreview={() => {}}
      />
    </>
  ))
  fake.push('ports.watchPorts', { kind: 'access', live: true, ports: 'p', manage: true })
  fake.push('ports.watchPorts', machine({ forwards: [preview()] }))
  fake.push('canvas.watchBoards', [planBoard()])
  await promisesSettled()
  const close = button('Close the preview of port 5173')!
  close.focus()
  fake.push('ports.watchPorts', machine({ forwards: [preview({ public: true })] }))
  await promisesSettled()
  expect(text()).toContain('Public')
  expect(button('Close the preview of port 5173') === close).toBe(true)
  expect(document.activeElement === close).toBe(true)

  const row = button('Plan')!
  row.focus()
  fake.push('canvas.watchBoards', [planBoard(), { board: 'c', name: 'Other', from: null }])
  await promisesSettled()
  expect(text()).toContain('Other')
  expect(button('Plan') === row).toBe(true)
  expect(document.activeElement === row).toBe(true)
})

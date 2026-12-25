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
  words.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await promisesSettled()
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

// What a page of the version Adea knows holds.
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
  button('Run widget')!.click()
  await promisesSettled()
  const frame = document.querySelector('iframe')!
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
  port.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await promisesSettled()
  expect(fake.made('ports.open')).toEqual([
    { workspace: 'w', ports: 'p', machine: 'm', port: 5173 },
  ])

  fake.push('ports.watchPorts', machine({ forwards: [preview({ public: true })] }))
  await promisesSettled()
  expect(text()).toContain('Public')
  button('Open the preview of port 5173')!.click()
  expect(opened).toEqual(['https://preview.example/'])
  button('Make private')!.click()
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
  button('New board')!.click()
  await promisesSettled()
  expect(fake.made('canvas.create')).toEqual([{ workspace: 'w', name: 'Board 2' }])
  expect(fake.watching('canvas.watchBoard')).toBe(true)
  button('Back')!.click()
  await promisesSettled()
  expect(fake.watching('canvas.watchBoard')).toBe(false)
  expect(text()).toContain('Board')
})

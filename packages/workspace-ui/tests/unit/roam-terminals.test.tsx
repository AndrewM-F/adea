import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// The pane needs a browser's fonts and canvas; what it draws has its own tests.
let attach: () => void = () => {}
mock.module('@adea-ai/dev-view/terminal', () => ({
  TerminalPane: (props: {
    connect: import('@adea-ai/dev-view/terminal').TerminalPaneProps['connect']
  }) => {
    attach = () =>
      void props.connect({ onFrame: () => {}, onClose: () => {} }, { fromSequence: '0' })
    return <div data-pane />
  },
}))

const { render } = await import('@solidjs/web')
const { RoamTerminals } = await import('../../src/roam/terminals')
const { RoamError } = await import('@adea-ai/types/roam/core')
type Ops = import('@adea-ai/types/roam/terminals').RoamTerminalOps
type Row = import('@adea-ai/types/roam/terminals').RoamTerminal
type Listed = Ops['terminals.watch']['event']
type Connection = import('@adea-ai/types/roam/core').RoamConnection<Ops>
type Handlers = { onEvent(event: unknown): void; onEnd?(error?: unknown): void }

const place = { machine: 'm', folder: '/r' }
const machine = { machine: 'm', name: 'Studio', access: 'use', status: 'ready' }
const row = (over: Partial<Row> = {}): Row => ({
  terminal: 't1',
  number: 1,
  name: '',
  location: place,
  openedAt: 0,
  run: { kind: 'running' },
  openedBy: 'person',
  mine: true,
  access: 'use',
  title: '',
  reachable: true,
  outputAt: null,
  ...over,
})

let dispose: (() => void) | undefined
let calls: { op: string; input: Record<string, unknown> }[] = []
let watches: { op: string; input: Record<string, unknown>; handlers: Handlers; live: boolean }[] =
  []
let answers: Record<string, (input: Record<string, unknown>) => unknown> = {}
let listed: Listed
const roam = {
  call: async (op: string, input: Record<string, unknown>) => {
    calls.push({ op, input })
    return answers[op]?.(input)
  },
  watch: (op: string, input: Record<string, unknown>, handlers: Handlers) => {
    const watch = { op, input, handlers, live: true }
    watches.push(watch)
    if (op === 'terminals.watch') handlers.onEvent(listed)
    return () => {
      watch.live = false
    }
  },
} as unknown as Connection

beforeEach(() => {
  calls = []
  watches = []
  answers = {}
  listed = { terminals: [], machines: [machine], place }
})
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((next) => setTimeout(next, 0))
}
const show = async () => {
  dispose = render(() => <RoamTerminals roam={roam} session="s" />, document.body)
  await settle()
}
const text = () => document.body.textContent ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (each) => each.getAttribute('aria-label') === name || each.textContent?.trim() === name
  )
const press = async (name: string) => {
  const found = button(name)
  if (!found) throw new Error(`no button ${name}`)
  found.click()
  await settle()
}
const tabs = () => [...document.querySelectorAll('[role=tab]')].map((each) => each.textContent)

test('names a tab by its name, then what its program shows, then its number', async () => {
  listed = {
    ...listed,
    terminals: [
      row({ terminal: 't3', number: 3, title: 'main.ts' }),
      row({ terminal: 't1', number: 1, title: 'me@host: /r' }),
      row({ terminal: 't2', number: 2, name: 'Server', title: 'x' }),
    ],
  }
  await show()
  expect(tabs()).toEqual(['Terminal 1', 'Server', 'main.ts'])
})

test('a busy terminal is stopped only after the person says so', async () => {
  listed = { ...listed, terminals: [row()] }
  answers['terminals.close'] = ({ force }) =>
    force ? { kind: 'closed' } : { kind: 'busy', program: 'vim' }
  await show()
  await press('Close Terminal 1')
  expect(text()).toContain('Stop vim?')
  expect(calls.filter(({ op }) => op === 'terminals.close')).toEqual([
    { op: 'terminals.close', input: { session: 's', terminal: 't1' } },
  ])
  await press('Stop')
  expect(calls.at(-1)).toEqual({
    op: 'terminals.close',
    input: { session: 's', terminal: 't1', force: true },
  })
})

test('a person who only watches can neither close nor open one', async () => {
  listed = {
    terminals: [row({ access: 'watch' })],
    machines: [{ ...machine, access: 'watch' }],
    place,
  }
  await show()
  expect(text()).toContain('Watching')
  expect(button('Close Terminal 1')).toBeUndefined()
  expect(button('New terminal')).toBeUndefined()
})

test('says how a program ended', async () => {
  listed = { ...listed, terminals: [row({ run: { kind: 'ended', at: 0, exitCode: 7 } })] }
  await show()
  expect(text()).toContain('Ended with code 7')
})

test('a terminal whose chat is gone is listed and can be stopped', async () => {
  await show()
  await press('Running on Studio')
  const watch = watches.find(({ op }) => op === 'terminals.watchMachine')!
  expect(watch.input).toEqual({ workspace: 's', machine: 'm' })
  const kept = { name: '', folder: '/work/site', startedAt: 0 }
  watch.handlers.onEvent({
    terminals: [
      { ...kept, kept: 'k1', owner: { kind: 'lost' }, exitCode: null },
      { ...kept, kept: 'k2', name: 'done', owner: { kind: 'lost' }, exitCode: 0 },
    ],
  })
  await settle()
  expect(text()).toContain('No chat')
  expect(button('Stop done')).toBeUndefined()
  await press('Stop site')
  expect(calls).toEqual([])
  await press('Stop')
  expect(calls).toEqual([
    { op: 'terminals.killOnMachine', input: { workspace: 's', machine: 'm', kept: 'k1' } },
  ])
})

test('closing the view ends its watches and closes no terminal', async () => {
  listed = { ...listed, terminals: [row()] }
  await show()
  dispose?.()
  dispose = undefined
  expect(watches.filter(({ live }) => live)).toEqual([])
  expect(calls.filter(({ op }) => op === 'terminals.close')).toEqual([])
})

test('a changed Roam is said in words', async () => {
  await show()
  watches[0]!.handlers.onEnd?.(new RoamError('unsupported'))
  await settle()
  expect(text()).toContain("Terminals don't work with this Roam version")
})

test('a terminal that failed for now can be tried again', async () => {
  listed = { ...listed, terminals: [row()] }
  await show()
  attach()
  watches.find(({ op }) => op === 'terminals.attach')!.handlers.onEnd?.(new RoamError('failed'))
  await settle()
  expect(document.querySelector('[data-pane]')).toBeNull()
  await press('Try again')
  expect(document.querySelector('[data-pane]')).not.toBeNull()
})

test('the keyboard stays in Terminals when the last one is closed', async () => {
  listed = { ...listed, terminals: [row()] }
  answers['terminals.close'] = () => {
    watches
      .find(({ op }) => op === 'terminals.watch')!
      .handlers.onEvent({ ...listed, terminals: [] })
    return { kind: 'closed' }
  }
  await show()
  button('Close Terminal 1')!.focus()
  await press('Close Terminal 1')
  expect(tabs()).toEqual([])
  expect(document.activeElement).not.toBe(document.body)
  expect(
    document.querySelector('section[aria-label="Terminals"]')!.contains(document.activeElement)
  ).toBe(true)
})

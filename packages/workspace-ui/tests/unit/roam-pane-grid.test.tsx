// Roam views side by side, driven by the fake connection and the address the host would hold.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Button } from '@adea-ai/ui/components/ui/button'
import type { RoamAddress, RoamLocation, RoamViewOps } from '@adea-ai/types/roam/views'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { setShortcutPlatform } = await import('@adea-ai/dev-view/shortcuts')
const { RoamPaneGrid } = await import('../../src/roam/views/roam-pane-grid')
const { fakeRoam } = await import('./roam-views-fake')
const { promisesSettled, until } = await import('./until')

const HOME = 'ses_1'
const NAMES: Record<string, string> = { a: 'Plan', b: 'Budget', c: 'Sketch' }
const at = (thing: string): RoamAddress => ({ workspace: HOME, thing })
const thing = (id: string) => ({
  thing: id,
  kind: 'doc',
  name: NAMES[id]!,
  view: null,
  from: null,
  openable: true,
  ticks: ['read'],
})
const ready = (id: string): RoamLocation => ({ kind: 'ready', path: [], thing: thing(id) })

let width = 1200
const observers = new Set<() => void>()
class Observer {
  constructor(private readonly changed: () => void) {}
  observe() {
    observers.add(this.changed)
  }
  unobserve() {}
  disconnect() {
    observers.delete(this.changed)
  }
}
globalThis.ResizeObserver = Observer as unknown as typeof ResizeObserver
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { get: () => width })

const disposers: (() => void)[] = []
beforeEach(() => {
  setShortcutPlatform('linux')
  width = 1200
  localStorage.clear()
})
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  setShortcutPlatform(undefined)
  await GlobalRegistrator.unregister()
})

function mount(initial?: RoamAddress, person = 'per_1') {
  const roam = fakeRoam<RoamViewOps>()
  const [address, setAddress] = createSignal<RoamAddress | undefined>(initial)
  // The host's history: Back returns to the entry before.
  const history: (RoamAddress | undefined)[] = [initial]
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <RoamPaneGrid
        roam={roam.connection}
        person={person}
        workspace={HOME}
        address={address()}
        onNavigate={(next, { replace }) => {
          if (replace) history[history.length - 1] = next
          else history.push(next)
          setAddress(next)
        }}
        render={(view, pane) => (
          <>
            <Button onClick={() => pane.onBack()}>All views</Button>
            <p data-view>{view().location.thing?.name}</p>
          </>
        )}
      />
    ),
    container
  )
  disposers.push(dispose)
  const answer = async () => {
    await promisesSettled()
    roam.emit('views.things', ['a', 'b', 'c'].map(thing))
    for (const id of ['a', 'b', 'c'])
      roam.emit('views.locate', ready(id), (input: RoamAddress) => input.thing === id)
    await promisesSettled()
  }
  return {
    roam,
    container,
    history,
    dispose,
    answer,
    go: async (next: RoamAddress | undefined) => {
      setAddress(next)
      await answer()
    },
    back: async () => {
      history.pop()
      setAddress(history.at(-1))
      await answer()
    },
    views: () => [...container.querySelectorAll('[data-view]')].map((view) => view.textContent),
    button: (name: string) => {
      const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
      if (!found) throw new Error(`no button ${name} in ${container.innerHTML}`)
      return found
    },
    pane: (name: string) =>
      container.querySelector<HTMLElement>(`section[aria-label="${name}"]`) ?? undefined,
    pick: async (name: string) => {
      const row = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === name
      )
      row!.click()
      await answer()
    },
  }
}

test('a link opens its view; a split picks another; Back returns to the first', async () => {
  const grid = mount(at('a'))
  await grid.answer()
  expect(grid.views()).toEqual(['Plan'])
  grid.button('Pin: Plan').click()
  await promisesSettled()
  expect(grid.button('Unpin: Plan').getAttribute('aria-pressed')).toBe('true')

  grid.button('Split Right: Plan').click()
  await grid.answer()
  expect(grid.pane('Open a view')).toBeDefined()
  await grid.pick('Budget')
  expect(grid.views()).toEqual(['Plan', 'Budget'])
  expect(grid.history).toEqual([at('a'), at('b')])

  await grid.back()
  expect(grid.views()).toEqual(['Plan', 'Budget'])
  expect(grid.pane('Plan')!.hasAttribute('data-focused')).toBe(true)
})

test('views close, reopen and move from the keyboard, with the shared shortcuts', async () => {
  const grid = mount(at('a'))
  await grid.answer()
  grid.button('Pin: Plan').click()
  await promisesSettled()
  await grid.go(at('b'))
  expect(grid.views()).toEqual(['Plan', 'Budget'])
  const press = async (init: KeyboardEventInit) => {
    const target = grid.container.querySelector('section[data-focused]')!
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    await grid.answer()
    return event.defaultPrevented
  }
  expect(await press({ key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true })).toBe(true)
  expect(grid.views()).toEqual(['Plan'])
  await press({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true })
  expect(grid.views()).toEqual(['Plan', 'Budget'])
  await press({ key: 'PageUp', ctrlKey: true, shiftKey: true })
  expect(grid.pane('Plan')!.hasAttribute('data-focused')).toBe(true)
  expect(await press({ key: 'x', code: 'KeyX' })).toBe(false)
})

test('the arrangement comes back for this person only, and holds no names', async () => {
  const first = mount(at('a'))
  await first.answer()
  first.button('Pin: Plan').click()
  await promisesSettled()
  await first.go(at('b'))
  first.dispose()
  const kept = Object.values({ ...localStorage }).join()
  expect(kept).toContain('"thing":"a"')
  for (const name of Object.values(NAMES)) expect(kept).not.toContain(name)

  const again = mount()
  await again.answer()
  expect(again.views()).toEqual(['Plan', 'Budget'])
  expect(again.history).toEqual([at('b')])

  const other = mount(undefined, 'per_2')
  await other.answer()
  expect(other.views()).toEqual([])
})

test('a view that is deleted or withheld clears, and a lost connection can be retried', async () => {
  const grid = mount(at('a'))
  await grid.answer()
  grid.roam.emit('views.locate', { kind: 'unavailable' })
  await until(() => grid.container.textContent!.includes('Not available'), 'the empty state')
  expect(grid.views()).toEqual([])
  expect(grid.container.textContent).not.toContain('Plan')
  grid.roam.emit('views.locate', ready('a'))
  await until(() => grid.views().length === 1, 'the view again')
  grid.roam.end('views.locate')
  await until(() => grid.container.textContent!.includes('stopped updating'), 'the lost state')
  grid.button('Try again').click()
  await grid.answer()
  expect(grid.views()).toEqual(['Plan'])
})

test('going back to the list of views keeps the keyboard in the pane', async () => {
  const grid = mount(at('a'))
  await grid.answer()
  const back = [...grid.container.querySelectorAll('button')].find(
    (each) => each.textContent === 'All views'
  )!
  back.focus()
  back.click()
  await grid.answer()
  expect(grid.views()).toEqual([])
  await until(() => !!document.activeElement?.closest('[data-pane-id]'), 'the focus in the pane')
})

test('a narrow window shows one view behind tabs, and the same arrangement when wide', async () => {
  const grid = mount(at('a'))
  await grid.answer()
  grid.button('Pin: Plan').click()
  await promisesSettled()
  await grid.go(at('b'))
  const resize = async (next: number) => {
    width = next
    for (const changed of observers) changed()
    flush()
    await grid.answer()
  }
  await resize(390)
  const tabs = () => [...grid.container.querySelectorAll<HTMLElement>('[role="tab"]')]
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Plan', 'Budget'])
  expect(tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true'])
  tabs()[0]!.click()
  await grid.answer()
  expect(tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])
  expect(grid.history.at(-1)).toEqual(at('a'))
  await resize(1200)
  expect(grid.container.querySelectorAll('section[data-pane-id]').length).toBe(2)
  expect(grid.pane('Plan')!.hasAttribute('data-focused')).toBe(true)
})

// Adding a machine goes step by step, each step in place of the last one.
// The pressed button leaves with its step, and the keyboard goes on into the next.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AddMachinePicker } = await import('../src/machines/add-machine-picker')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const active = () => document.activeElement
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent ?? '').trim() === name
  )
const press = async (find: () => HTMLElement | null | undefined, what: string) => {
  await until(() => Boolean(find()), what)
  find()!.focus()
  find()!.click()
}
const nothing = (): void => undefined
const way = (name: string) => () =>
  [...document.querySelectorAll('button')].find((item) => item.textContent?.startsWith(name))

test('Add machine: each step and Back keep the place', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <AddMachinePicker
        configHosts={[]}
        taken={[]}
        busy={false}
        progress={() => undefined}
        inProgress={false}
        canPair
        onStartAdd={nothing}
        onAddAll={nothing}
        onPair={nothing}
        onShowPaired={nothing}
      />
    ),
    host
  )
  await press(way('SSH'), 'SSH')
  await until(() => active()?.getAttribute('aria-label') === 'Search hosts', 'the SSH step')
  await press(() => button('Back'), 'Back')
  await until(() => active() === way('SSH')(), 'SSH to have focus')
  await press(way('Direct pair'), 'Direct pair')
  await until(
    () => active()?.closest('[role="radiogroup"]') !== null && active() !== document.body,
    'the direction to have focus'
  )
  await press(() => button('Continue'), 'Continue')
  await until(() => active()?.getAttribute('name') === 'invite', 'the pairing line to have focus')
  dispose()
  host.remove()
  expect(document.querySelector('form')).toBeNull()
})

const reading = () =>
  ({
    status: 'ready',
    items: [{ id: 'n1', label: 'Rack', machineCode: 'AB12', addresses: [] }],
  }) as never

test('Add machine: a new reading of the nearby machines keeps the open form', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  let readAgain = nothing
  const dispose = render(() => {
    const [nearby, setNearby] = createSignal(reading())
    readAgain = () => void setNearby(reading())
    return (
      <AddMachinePicker
        configHosts={[]}
        taken={[]}
        busy={false}
        progress={() => undefined}
        inProgress={false}
        canPair
        clientOnly
        initialMethod="pairing"
        nearby={nearby()}
        onStartAdd={nothing}
        onAddAll={nothing}
        onPair={nothing}
        onPairNearby={nothing}
        onShowPaired={nothing}
      />
    )
  }, host)
  await press(() => button('Pair Rack'), 'the nearby machine')
  const name = () =>
    host.querySelector<HTMLInputElement>('form[aria-label="Pair Rack"] input[name="name"]')
  await until(() => name() !== null, 'its form')
  const field = name()!
  field.focus()
  field.value = 'rack-1'
  readAgain()
  flush()
  expect(name()).toBe(field)
  expect(active()).toBe(field)
  dispose()
  host.remove()
})

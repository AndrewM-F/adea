// Where the keyboard goes when the control it was on is turned off or removed.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createFocusKeeper } = await import('../src/focus-return')
const { promisesSettled } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

test('a control off only while work runs keeps focus; one left off or removed goes home', async () => {
  const region = document.createElement('div')
  region.innerHTML = '<h1 tabindex="-1">Title</h1><button>Merge</button>'
  document.body.append(region)
  const home = region.querySelector('h1')!
  const button = region.querySelector('button')!
  const keeper = createFocusKeeper(() => home.focus())
  keeper.watch(region)
  const turn = async (off: boolean, working: boolean) => {
    if (off) button.blur()
    button.disabled = off
    keeper.settle(working)
    await promisesSettled()
  }

  button.focus()
  await turn(true, true)
  expect(document.activeElement === document.body).toBe(true)
  await turn(false, false)
  expect(document.activeElement === button).toBe(true)

  await turn(true, true)
  await turn(true, false)
  expect(document.activeElement === home).toBe(true)

  button.disabled = false
  button.focus()
  button.remove()
  keeper.settle()
  await promisesSettled()
  expect(document.activeElement === home).toBe(true)
  region.remove()
})

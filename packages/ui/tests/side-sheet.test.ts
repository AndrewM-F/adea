import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { closeSideSheet, exclusiveSideSheet } from '../src/lib/side-sheet'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// Solid 2 forbids writes inside an owner, so the sheets are created in a root
// and opened from the test body, as a click handler would.
function sheets<const N extends number>(count: N) {
  return createRoot((dispose) => ({
    dispose,
    list: Array.from({ length: count }, () => sheet()),
  }))
}

function sheet() {
  const [open, setOpen] = createSignal(false)
  let closes = 0
  exclusiveSideSheet(open, () => {
    closes += 1
    setOpen(false)
  })
  return { open, setOpen, closes: () => closes }
}
type Sheet = ReturnType<typeof sheet>

test('opening one side sheet closes the one that was open', async () => {
  const { dispose, list } = sheets(3)
  const [resources, appearance, home] = list as [Sheet, Sheet, Sheet]
  flush()
  resources.setOpen(true)
  await tick()
  expect(resources.open()).toBe(true)

  appearance.setOpen(true)
  await tick()
  expect(resources.open()).toBe(false)
  expect(resources.closes()).toBe(1)
  expect(appearance.open()).toBe(true)

  home.setOpen(true)
  await tick()
  expect(appearance.open()).toBe(false)
  expect(home.open()).toBe(true)
  expect(resources.closes()).toBe(1)
  dispose()
})

test('the open sheet closes for something else, and can open again', async () => {
  const { dispose, list } = sheets(2)
  const [resources, appearance] = list as [Sheet, Sheet]
  flush()
  resources.setOpen(true)
  await tick()
  closeSideSheet()
  await tick()
  expect(resources.open()).toBe(false)
  expect([resources.closes(), appearance.closes()]).toEqual([1, 0])
  resources.setOpen(true)
  await tick()
  expect(resources.open()).toBe(true)
  dispose()
})

test('a sheet closed by its own hand leaves the others alone', async () => {
  const { dispose, list } = sheets(2)
  const [resources, appearance] = list as [Sheet, Sheet]
  flush()
  resources.setOpen(true)
  await tick()
  resources.setOpen(false)
  appearance.setOpen(true)
  await tick()
  expect(resources.closes()).toBe(0)
  appearance.setOpen(false)
  resources.setOpen(true)
  await tick()
  expect(appearance.closes()).toBe(0)
  expect(resources.open()).toBe(true)
  dispose()
})

import { expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'
import { exclusiveSideSheet } from '../src/lib/side-sheet'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function sheet() {
  const [open, setOpen] = createSignal(false)
  let closes = 0
  exclusiveSideSheet(open, () => {
    closes += 1
    setOpen(false)
  })
  return { open, setOpen, closes: () => closes }
}

test('opening one side sheet closes the one that was open', async () => {
  await createRoot(async (dispose) => {
    const resources = sheet()
    const appearance = sheet()
    const home = sheet()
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
})

test('a sheet closed by its own hand leaves the others alone', async () => {
  await createRoot(async (dispose) => {
    const resources = sheet()
    const appearance = sheet()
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
})

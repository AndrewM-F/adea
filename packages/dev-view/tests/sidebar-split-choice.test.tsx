// A divider the person moves is their choice and is kept for the next window; a size the group
// settles on by itself is not. The divider is recognised by the published handle's slot (the
// split once looked for corvu's attribute, which ui-sdk's handle does not carry, so no move was
// ever kept). The DOM is registered before Solid loads because its browser build decides what
// it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
// Without an observer the split lays out at once.
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined

const { render } = await import('@solidjs/web')
const { SidebarSplit, SIDEBAR_SPLIT_STORAGE_KEY } = await import('../src/sidebar/sidebar-split')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('a keyboard move of the divider is kept', async () => {
  localStorage.removeItem(SIDEBAR_SPLIT_STORAGE_KEY)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SidebarSplit top={<p>Projects</p>} bottom={<p>Files</p>} bottomId="files" />,
    host
  )
  await settle()
  const handle = host.querySelector<HTMLElement>('[role="separator"]')
  expect(handle).not.toBeNull()
  expect(localStorage.getItem(SIDEBAR_SPLIT_STORAGE_KEY)).toBeNull()
  handle!.focus()
  // Up: Projects never takes more than half, so the divider only moves up from the default.
  handle!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  await settle()
  expect(localStorage.getItem(SIDEBAR_SPLIT_STORAGE_KEY)).not.toBeNull()
  dispose()
  host.remove()
})

// Owner feedback 2026-12-02: Projects fits its rows, up to half; Files fills the rest. Before the
// projects are measured (no layout here) that is the half.
test('with no kept split and nothing measured, Projects takes half', async () => {
  localStorage.removeItem(SIDEBAR_SPLIT_STORAGE_KEY)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SidebarSplit top={<p>Projects</p>} bottom={<p>Files</p>} bottomId="files" />,
    host
  )
  await settle()
  const handle = host.querySelector<HTMLElement>('[role="separator"]')
  expect(Number(handle!.getAttribute('aria-valuenow'))).toBeCloseTo(50, 0)
  dispose()
  host.remove()
})

test('a double click on the divider forgets the kept split and goes back to the default', async () => {
  localStorage.setItem(SIDEBAR_SPLIT_STORAGE_KEY, '0.3')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SidebarSplit top={<p>Projects</p>} bottom={<p>Files</p>} bottomId="files" />,
    host
  )
  await settle()
  const handle = host.querySelector<HTMLElement>('[role="separator"]')
  expect(handle).not.toBeNull()
  // The kept share is the one laid out.
  expect(Number(handle!.getAttribute('aria-valuenow'))).toBeCloseTo(30, 0)
  handle!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  await settle()
  expect(localStorage.getItem(SIDEBAR_SPLIT_STORAGE_KEY)).toBeNull()
  expect(Number(handle!.getAttribute('aria-valuenow'))).toBeCloseTo(50, 0)
  dispose()
  host.remove()
})

test('a kept split past half is held to half: Files keeps at least half the sidebar', async () => {
  localStorage.setItem(SIDEBAR_SPLIT_STORAGE_KEY, '0.8')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SidebarSplit top={<p>Projects</p>} bottom={<p>Files</p>} bottomId="files" />,
    host
  )
  await settle()
  const handle = host.querySelector<HTMLElement>('[role="separator"]')
  expect(Number(handle!.getAttribute('aria-valuenow'))).toBeCloseTo(50, 0)
  dispose()
  host.remove()
})

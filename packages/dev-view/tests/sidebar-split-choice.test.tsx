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
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
  await import('@adea-ai/ui/components/ui/dropdown-menu')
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

test('Enter on the divider, like a double click, forgets the kept split and goes back to the default', async () => {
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
  handle!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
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

// Reported 2026-12-25: with a row's menu open over the divider, the item on it did nothing. The
// divider takes a press near it from anything inside the group, and a menu is drawn on top of the
// page while it stays under its row in the document.
test('a menu item that lies over the divider can be clicked', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  let clicks = 0
  // Where a browser with the popover API keeps the menu.
  const under = document.createElement('div')
  const dispose = render(
    () => (
      <SidebarSplit
        top={
          <>
            {under}
            <DropdownMenu>
              <DropdownMenuTrigger>Options</DropdownMenuTrigger>
              <DropdownMenuContent portalMount={under}>
                <DropdownMenuItem onSelect={() => (clicks += 1)}>Task folders</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
        bottom={<p>Files</p>}
        bottomId="files"
      />
    ),
    host
  )
  await settle()
  const handle = host.querySelector<HTMLElement>('[role="separator"]')!
  handle.getBoundingClientRect = () => new DOMRect(0, 280, 200, 1)
  host.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click()
  await settle()
  await settle()
  const item = host.querySelector<HTMLElement>('[role="menuitem"]')!
  const at = { bubbles: true, cancelable: true, clientX: 50, clientY: 281, button: 0 }
  const pointer = { ...at, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
  item.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }))
  item.dispatchEvent(new PointerEvent('pointerup', pointer))
  item.dispatchEvent(new MouseEvent('click', at))
  expect(clicks).toBe(1)
  dispose()
  host.remove()
})

import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

const { render } = await import('@solidjs/web')
const { globalWorkspaceRailSlots, RailHomeMark } = await import('../../src/global-workspace-rail')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const railButton = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)

test('an app added from the App Library carries a dot on its rail icon', async () => {
  dispose = render(() => {
    const slots = globalWorkspaceRailSlots({
      accountMenu: <span />,
      views: ['agent', 'dev', 'kanban'],
      newViews: ['kanban'],
      view: 'agent',
      onOpenPlugins: () => {},
      onOpenAppLibrary: () => {},
      onViewChange: () => {},
    })
    return slots.rail
  }, document.body)
  await settle()
  // The frame makes the scrolling list a Tab stop: it is the named group, not a bare box.
  const list = document.querySelector('[data-slot="global-rail-destinations"]')!
  expect(list.getAttribute('role')).toBe('group')
  expect(list.getAttribute('aria-label')).toBe('Workspace views')
  expect(list.querySelector('[role="group"]')).toBeNull()
  const kanban = railButton('Kanban')!
  expect(kanban.dataset.new).toBe('true')
  expect(kanban.querySelector('[data-slot="rail-new-dot"]')).not.toBeNull()
  expect(kanban.getAttribute('aria-description')).toBe('New')
  const dev = railButton('Dev view')!
  expect(dev.dataset.new).toBeUndefined()
  expect(dev.querySelector('[data-slot="rail-new-dot"]')).toBeNull()
})

test('the rail mark opens Home on click and stays out of the tab order', async () => {
  let opened = 0
  dispose = render(
    () => (
      <RailHomeMark onOpenHome={() => opened++}>
        <svg />
      </RailHomeMark>
    ),
    document.body
  )
  await settle()
  const mark = document.querySelector<HTMLButtonElement>('[data-slot="rail-home-mark"]')!
  expect(mark.tabIndex).toBe(-1)
  expect(mark.getAttribute('aria-hidden')).toBe('true')
  mark.click()
  expect(opened).toBe(1)
})

// Andrew, Dec 11: a closed Worktree session's tab stays, muted, with a trash can in place of its X
// and Delete worktree in its menu; right-clicking any tab opens its menu without its hover card.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { pause: wait, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const mount = (view: () => unknown) => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(view as never, host)
  flush()
  return {
    host,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

const card = () => document.querySelector('[data-dev-session-tab-panes]')

// Hover cards and tooltips open after a rest. The rests run on a fake clock the test moves.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

test('a closed worktree tab is muted, picks on click, and deletes its worktree from the trash can', async () => {
  const selected: string[] = []
  const deleted: string[] = []
  const closed: string[] = []
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[
        { id: 'leaf-a', label: 'Pi', status: 'idle' },
        {
          id: 'wt-b',
          label: 'adea/feature',
          status: 'idle',
          closed: true,
          execution: { mode: 'worktree', machine: 'This computer', environment: 'adea/feature' },
        },
      ]}
      activeId="leaf-a"
      onSelect={(id) => selected.push(id)}
      onClose={(id) => closed.push(id)}
      onDeleteWorktree={(id) => deleted.push(id)}
    />
  ))
  const wrap = host.querySelector('[data-dev-session-tab-closed]')!
  expect(wrap.querySelector('[data-dev-session-tab="wt-b"]')).not.toBeNull()
  expect(wrap.textContent).toContain('Worktree kept')
  // The live tab keeps its X; the closed one has a trash can that deletes, never closes.
  expect(host.querySelector('[data-dev-session-tab-delete-worktree="leaf-a"]')).toBeNull()
  const trash = wrap.querySelector<HTMLElement>('[data-dev-session-tab-delete-worktree="wt-b"]')!
  expect(trash.getAttribute('aria-label')).toBe('Delete adea/feature')
  trash.click()
  expect(deleted).toEqual(['wt-b'])
  expect(closed).toEqual([])
  // A click on the tab picks it (the host then starts a session in the worktree).
  const trigger = wrap.querySelector<HTMLElement>('[data-dev-session-tab="wt-b"]')!
  trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
  trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  trigger.click()
  await until(() => selected.length > 0, 'closed worktree tab selection')
  expect(selected).toEqual(['wt-b'])
  done()
})

test("a closed tab's menu offers Delete worktree instead of Close", async () => {
  const deleted: string[] = []
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[{ id: 'wt-b', label: 'adea/feature', status: 'idle', closed: true }]}
      activeId={undefined}
      onSelect={() => undefined}
      onClose={() => undefined}
      onRename={() => undefined}
      onDeleteWorktree={(id) => deleted.push(id)}
    />
  ))
  const trigger = host.querySelector<HTMLElement>('[data-dev-session-tab="wt-b"]')!
  trigger.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
  )
  flush()
  await wait(20)
  const item = document.querySelector<HTMLElement>('[data-dev-session-tab-delete-worktree-item]')
  expect(item).not.toBeNull()
  expect(item!.textContent).toContain('Delete worktree')
  expect(document.body.textContent).not.toContain('Close')
  done()
})

test('right-clicking a tab shuts its hover card and opens its menu', async () => {
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[{ id: 'leaf-a', label: 'Pi', status: 'idle' }]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
      onRename={() => undefined}
    />
  ))
  const wrap = host.querySelector<HTMLElement>('[data-dev-session-tab-wrap]')!
  const trigger = host.querySelector<HTMLElement>('[data-dev-session-tab="leaf-a"]')!
  // The pointer rests on the tab: its hover card opens.
  for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter'])
    wrap.dispatchEvent(new MouseEvent(type, { bubbles: type.endsWith('over') }))
  await wait(650)
  flush()
  expect(card()).not.toBeNull()
  trigger.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
  )
  flush()
  await wait(400)
  flush()
  expect(document.body.textContent).toContain('Rename')
  expect(card()).toBeNull()
  // Still resting on the tab with the menu open: the card does not come back.
  for (const type of ['pointermove', 'mousemove'])
    wrap.dispatchEvent(new MouseEvent(type, { bubbles: true }))
  await wait(650)
  flush()
  expect(card()).toBeNull()
  done()
})

// Andrew, Dec 13: "If I hover over the close or delete icons on the tabs the tab info tooltips
// should be hidden while the icon button action tooltips are displayed."
const tip = (text: string) =>
  [...document.querySelectorAll('[role="tooltip"]')].find((node) =>
    node.textContent?.includes(text)
  )
const enter = (node: HTMLElement, from?: HTMLElement) => {
  for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter'])
    node.dispatchEvent(
      new PointerEvent(type, {
        bubbles: type.endsWith('over'),
        ...(from ? { relatedTarget: from } : {}),
      })
    )
}
const leave = (node: HTMLElement, to: HTMLElement) => {
  for (const type of ['pointerout', 'pointerleave', 'mouseout', 'mouseleave'])
    node.dispatchEvent(new PointerEvent(type, { bubbles: type.endsWith('out'), relatedTarget: to }))
}

for (const closed of [false, true]) {
  const name = closed ? 'delete' : 'close'
  test(`on a tab's ${name} button its tooltip shows and the tab's hover card does not`, async () => {
    const { host, done } = mount(() => (
      <DevSessionTabs
        projectName="adea"
        tabs={[{ id: 'leaf-a', label: 'Pi', status: 'idle', ...(closed ? { closed } : {}) }]}
        activeId={closed ? undefined : 'leaf-a'}
        onSelect={() => undefined}
        onClose={() => undefined}
        onDeleteWorktree={() => undefined}
      />
    ))
    const wrap = host.querySelector<HTMLElement>('[data-dev-session-tab-wrap]')!
    const trigger = host.querySelector<HTMLElement>('[data-dev-session-tab="leaf-a"]')!
    const button = host.querySelector<HTMLElement>('[data-dev-session-tab-close="leaf-a"]')!
    const action = closed ? 'Delete worktree' : 'Close session'
    // Straight onto the button: the tab's card never opens, the button's tooltip does.
    enter(wrap)
    enter(button, wrap)
    await wait(800)
    flush()
    expect(card()).toBeNull()
    expect(tip(action)).toBeDefined()
    // Back onto the tab itself: the card opens after its rest.
    leave(button, trigger)
    enter(trigger, button)
    await wait(800)
    flush()
    expect(card()).not.toBeNull()
    // Onto the button again with the card open: the card shuts, the button's tooltip shows.
    leave(trigger, button)
    enter(button, trigger)
    await wait(800)
    flush()
    expect(card()).toBeNull()
    expect(tip(action)).toBeDefined()
    done()
  })
}

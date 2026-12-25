// The toolbar's chips by voice and keyboard: a chip answers to the text on it, and Restore
// default, which goes once pressed, passes the focus on.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { TerminalToolbarChips } = await import('../../src/terminal-toolbar-chips')

test('chips are named by their text, and Restore default passes the focus to them', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <TerminalToolbarChips />, host)
  flush()
  const chips = [...host.querySelectorAll<HTMLElement>('[data-toolbar-chip]')]
  expect(chips.length).toBeGreaterThan(20)
  for (const chip of chips) {
    expect(chip.getAttribute('aria-label')!.toLowerCase()).toContain(
      chip.textContent!.trim().toLowerCase()
    )
  }
  const branch = host.querySelector<HTMLElement>('[data-toolbar-chip="branch"]')!
  branch.focus()
  branch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
  flush()
  await Promise.resolve()
  const restore = [...host.querySelectorAll('button')].find(
    (button) => button.textContent === 'Restore default'
  )!
  restore.focus()
  restore.click()
  flush()
  await Promise.resolve()
  expect(restore.isConnected).toBe(false)
  expect(
    document.activeElement?.closest('[data-toolbar-zone]')?.getAttribute('data-toolbar-zone')
  ).toBe('top')
  dispose()
  host.remove()
})

// Keys drawn next to an action follow Settings › Keyboard shortcuts while the view stays open:
// Settings is a dialog over the Dev view, so nothing behind it is built again. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DevEmptyView } = await import('../src/dev-empty-view')
const { PaneActions } = await import('../src/layout/pane-actions')
const { TerminalSessionTips } = await import('../src/terminal/session-tips')
const { setShortcutPlatform } = await import('../src/shortcuts')
const { resetShortcuts, setShortcutChord } = await import('../src/shortcut-settings')

let dispose: (() => void) | undefined
beforeEach(() => {
  setShortcutPlatform('linux')
  resetShortcuts()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  resetShortcuts()
})
afterAll(async () => {
  setShortcutPlatform(undefined)
  await GlobalRegistrator.unregister()
})

const move = (id: string, chord: Parameters<typeof setShortcutChord>[1]) => {
  expect(setShortcutChord(id, chord)).toEqual({ ok: true })
  flush()
}
/** The keys on the row that names `label`; undefined when it is not listed. */
const keysOf = (label: string) => {
  const term = [...document.querySelectorAll('dt')].find((dt) => dt.textContent === label)
  return term?.nextElementSibling?.textContent
}

test('a pane action names its new keys at once, and none while off', () => {
  dispose = render(
    () => (
      <PaneActions
        paneName="terminal"
        floating={false}
        zoomed={false}
        canFloat
        canZoom
        canSplit
        onSplit={() => undefined}
        onFloat={() => undefined}
        onZoom={() => undefined}
        onClose={() => undefined}
      />
    ),
    document.body
  )
  const split = document.querySelector('[data-pane-action="dev.split-right"]')!
  expect(split.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+D')
  move('dev.split-right', { ctrl: true, alt: true, key: 'y' })
  expect(split.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+Y')
  move('dev.split-right', null)
  expect(split.hasAttribute('aria-keyshortcuts')).toBe(false)
})

for (const [name, view] of [
  ['the empty terminal view', () => <DevEmptyView circumstance="no-terminal" />],
  ['the new terminal tips', () => <TerminalSessionTips onDismiss={() => undefined} />],
] as const)
  test(`${name} lists the new keys at once, and leaves out a shortcut that is off`, () => {
    dispose = render(view, document.body)
    expect(keysOf('New tab')).toBe('Ctrl⇧T')
    move('dev.new-terminal', { ctrl: true, alt: true, key: 'y' })
    expect(keysOf('New tab')).toBe('CtrlAltY')
    move('dev.new-terminal', null)
    expect(keysOf('New tab')).toBeUndefined()
  })

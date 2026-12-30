// The Files section's bar in the Dev sidebar: its Collapse / Expand control explains itself in a
// tip with the Show or hide Files keys the person has now, in both states. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { TooltipProvider } = await import('@adea-ai/ui/components/ui/tooltip')
const { FilesSectionBar } = await import('../src/sidebar/files-section-bar')
const { resetShortcuts, setShortcutChord } = await import('../src/shortcut-settings')
const { shortcutTooltip } = await import('../src/shortcut-tooltip')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  resetShortcuts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms: number) => pause(ms)

async function hoverTip(control: HTMLElement): Promise<string | null> {
  control.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
  control.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
  flush()
  await wait(40)
  const text = document.querySelector('[role="tooltip"]:not([hidden])')?.textContent ?? null
  control.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }))
  flush()
  await wait(40)
  return text
}

function mountBar(expanded: boolean) {
  dispose = render(
    () => (
      <TooltipProvider openDelay={0} closeDelay={0}>
        <FilesSectionBar expanded={expanded} label="adea" icon="folder" onToggle={() => {}} />
      </TooltipProvider>
    ),
    document.body
  )
  return document.querySelector<HTMLButtonElement>('.dev-sidebar-files__bar > button')!
}

test('the collapsed bar explains Expand files with its keys', async () => {
  const button = mountBar(false)
  const keys = shortcutTooltip('dev.files-toggle')!
  expect(keys.length).toBeGreaterThan(0)
  expect(button.getAttribute('aria-keyshortcuts')).toBeTruthy()
  expect(await hoverTip(button)).toBe(`Expand files${keys.join('')}`)
})

test('the keys follow a rebinding, and leave the tip when the shortcut is off', async () => {
  const button = mountBar(false)
  expect(
    setShortcutChord('dev.files-toggle', { key: 'y', ctrl: true, alt: true, shift: true }).ok
  ).toBe(true)
  flush()
  const moved = shortcutTooltip('dev.files-toggle')!
  expect(await hoverTip(button)).toBe(`Expand files${moved.join('')}`)
  expect(button.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+Shift+Y')
  expect(setShortcutChord('dev.files-toggle', null).ok).toBe(true)
  flush()
  expect(await hoverTip(button)).toBe('Expand files')
  expect(button.hasAttribute('aria-keyshortcuts')).toBe(false)
})

test('with no branch to name, the bar over Git reads Git', () => {
  dispose = render(
    () => (
      <TooltipProvider>
        <FilesSectionBar expanded icon="branch" onToggle={() => {}} />
      </TooltipProvider>
    ),
    document.body
  )
  expect(document.querySelector('.dev-sidebar-files__bar-label')?.textContent).toBe('Git')
})

// Up to @adea-ai/ui 0.171.x ActionButton held back the tip of any aria-expanded="true" control,
// so "Collapse files" never showed while the section was open. Drop this gate once the pin is
// 0.172.0 or later.
const { version: uiVersion } = (await import('@adea-ai/ui/package.json')) as { version: string }

test.skipIf(!Bun.semver.satisfies(uiVersion, '>=0.172.0'))(
  'the expanded bar explains Collapse files with its keys',
  async () => {
    const button = mountBar(true)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const keys = shortcutTooltip('dev.files-toggle')!
    expect(await hoverTip(button)).toBe(`Collapse files${keys.join('')}`)
  }
)

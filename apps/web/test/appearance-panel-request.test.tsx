// Opening the Appearance panel from Settings (or a `#settings/...` link) shows what is saved now. A
// panel that had been open before kept the settings of that time, and its first change previewed
// them over the app: a zoomed window dropped back to the old text size.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ThemeProvider, useTheme } = await import('@adea-ai/app-framework/appearance-host')
const { WorkspaceAppearanceControl, requestAppearancePanel } =
  await import('../src/components/workspace-appearance-control')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function until<T>(read: () => T | null | undefined): Promise<T> {
  const deadline = Date.now() + 4_000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const sizeField = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="UI font size in pixels"]')

test('a request opens the panel on what is saved now, not on what an earlier open read', async () => {
  let theme!: ReturnType<typeof useTheme>
  const Probe = () => {
    theme = useTheme()
    return null
  }
  dispose = render(
    () => (
      <ThemeProvider>
        <Probe />
        <WorkspaceAppearanceControl />
      </ThemeProvider>
    ),
    document.body
  )
  requestAppearancePanel('global')
  expect((await until(sizeField)).value).toBe('14')
  const cancel = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Cancel'
  )!
  cancel.click()
  await until(() => !sizeField())

  theme.zoomFonts('in')
  await until(() => theme.selection().fonts?.ui.size === 15)
  requestAppearancePanel('global')
  expect((await until(sizeField)).value).toBe('15')
})

test('hiding the top-bar button omits the trigger while keeping Settings hand-over working', async () => {
  dispose = render(
    () => (
      <ThemeProvider>
        <WorkspaceAppearanceControl showButton={false} />
      </ThemeProvider>
    ),
    document.body
  )
  expect(document.querySelector('button[aria-label="Appearance settings"]')).toBeNull()
  requestAppearancePanel('global')
  expect(await until(sizeField)).toBeTruthy()
})

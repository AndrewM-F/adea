import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createComponent, createSignal, flush } = await import('solid-js')
const { ApplicationShell } = await import('@adea-ai/app-framework/app-shell')

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function eventually<T>(find: () => T | null | undefined): Promise<T | undefined> {
  const deadline = Date.now() + 2000
  for (;;) {
    const found = find()
    if (found || Date.now() > deadline) return found ?? undefined
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// The Nov 27 live cert's touch-sidebar flakes (conventional-workspace.spec.ts, "touch workspace
// sidebar actions": navigationDialog not found). Up to @adea-ai/app-framework 0.63.3 the shell
// drew a plain Button as the sidebar toggle while its ActionButton chunk loaded and then replaced
// it, so a tap or focus that reached the stand-in was lost with it. 0.63.4 (app-framework !357)
// holds the slot with an inert placeholder, so the first toggle anyone can reach is the one that
// stays. Its own file: the control loads lazily once per module, and this has to see the shell's
// first render, before that load has landed.
test('the workspace pane toggle is one control from boot, so focus and a press during boot are kept', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const [open, setOpen] = createSignal(false)
  disposers.push(
    render(
      () =>
        createComponent(ApplicationShell, {
          name: 'ADEA',
          mark: document.createElement('span'),
          destinations: [],
          activeDestination: '',
          onNavigate: () => {},
          title: 'Workspace',
          content: document.createElement('p'),
          get pane() {
            return { open: open(), onOpenChange: setOpen, id: 'workspace-pane', label: 'sidebar' }
          },
        }),
      root
    )
  )
  flush()
  const first = (await eventually(() =>
    root.querySelector<HTMLButtonElement>('[aria-label="Expand sidebar"]')
  ))!
  expect(first).toBeDefined()
  first.focus()
  for (let frame = 0; frame < 20; frame += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
  const toggles = root.querySelectorAll('[aria-label$=" sidebar"]')
  expect(toggles.length).toBe(1)
  expect(toggles[0]).toBe(first)
  expect(first.isConnected).toBe(true)
  expect(document.activeElement).toBe(first)
  first.click()
  flush()
  expect(open()).toBe(true)
})

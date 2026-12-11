import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

const { render } = await import('@solidjs/web')
const { AppLibraryPage } = await import('../../src/app-library-page')
const { defaultRailPreferences } = await import('../../src/rail-preferences')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the App Library footer keeps the reorder hint and plugins note in one row', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={defaultRailPreferences}
        onReorder={() => ''}
        onSetEnabled={() => {}}
        onOpen={() => {}}
        onReset={() => {}}
      />
    ),
    root
  )
  const footer = document.querySelector('.workspace-app-library__footer')!
  const lines = [...footer.children].map((child) => child.textContent?.trim())
  // Exactly the two visible lines share the row; the live region sits outside it.
  expect(lines).toEqual(['Drag to reorder.', 'Plugins, skills and connectors live in Plugins.'])
  expect(footer.lastElementChild?.classList.contains('workspace-app-library__footer-note')).toBe(
    true
  )
  expect(footer.querySelector('[role="status"]')).toBeNull()
  expect(document.querySelector('.workspace-app-library > [role="status"]')).not.toBeNull()
})

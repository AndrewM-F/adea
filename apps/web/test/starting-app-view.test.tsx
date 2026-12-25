import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { StartingAppView } = await import('../src/components/starting-app-view')
afterAll(() => GlobalRegistrator.unregister())

test('a window that waits for one app shows the bar, then names the app it waits for', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const said = new Promise<void>((resolve) => {
    new MutationObserver(() => {
      if (root.textContent?.includes('Quick Notes is still loading')) resolve()
    }).observe(root, { childList: true, subtree: true, characterData: true })
  })
  const dispose = render(() => <StartingAppView name="Quick Notes" saySoAfterMs={0} />, root)
  expect(root.querySelector('main')?.getAttribute('aria-busy')).toBe('true')
  expect(root.textContent).not.toContain('still loading')
  await said
  dispose()
})

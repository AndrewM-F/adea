// The Connect account menu sends a git-only host to the settings page that holds its credentials,
// and its hint names that page. The DOM is registered before the components load because Solid's
// browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlSidebar } = await import('../src/source-control-app/components/sidebar')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const trigger = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Connect account')
  )
const gitea = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) =>
    entry.textContent?.includes('Gitea')
  )

test('a git-only host names Overrides, where its credentials are set', async () => {
  const state = {
    selection: () => undefined,
    shortcutCounts: () => ({ needsYou: 0, ready: 0 }),
    tree: () => ({ owners: [], archived: [], unregistered: [] }),
    catalogLoaded: () => true,
    catalogError: () => undefined,
    hiddenOrganizations: () => [],
    openMembershipShown: () => false,
    isRepoHidden: () => false,
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <SourceControlSidebar
        state={state as never}
        open
        onOpenChange={() => {}}
        onConnect={() => {}}
        onGitHosting={() => {}}
      />
    ),
    host
  )
  await until(() => trigger() !== undefined, 'the Connect account menu')
  trigger()!.click()
  await until(() => gitea() !== undefined, 'the Gitea row')
  expect(gitea()!.getAttribute('title')).toBe('Clone and push credentials, in Settings › Overrides')
  dispose()
})

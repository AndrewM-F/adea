// A link to `/invite` or `/guest` differs from the last one only after its `#`, so a tab that is
// already there loads nothing by itself when the next one is opened in it.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/invite' })
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { AcceptInvitation } = await import('../src/components/accept-invitation')
const { GuestSharePage } = await import('../src/components/guest-share-page')

const changed = () => window.dispatchEvent(new Event('hashchange'))

for (const [page, Page, fragment] of [
  ['an invitation', AcceptInvitation, '#token=another'],
  ['a guest link', GuestSharePage, '#another'],
] as const)
  test(`${page} opened in a tab that shows the last one loads the page again`, async () => {
    const reload = spyOn(window.location, 'reload').mockImplementation(() => undefined)
    const host = document.body.appendChild(document.createElement('div'))
    const dispose = render(
      () => (
        <AgentHqQueryProvider>
          <Page />
        </AgentHqQueryProvider>
      ),
      host
    )
    await new Promise((resolve) => setTimeout(resolve))

    // The address without a link names nothing to open.
    changed()
    expect(reload).not.toHaveBeenCalled()

    window.history.replaceState(null, '', fragment)
    changed()
    expect(reload).toHaveBeenCalledTimes(1)

    dispose()
    changed()
    expect(reload).toHaveBeenCalledTimes(1)
    reload.mockRestore()
    window.history.replaceState(null, '', '/invite')
  })

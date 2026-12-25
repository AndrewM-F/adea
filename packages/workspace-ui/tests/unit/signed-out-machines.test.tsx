// Settings › Machines › Your machines on a desktop with no account: this computer is all there is
// to show. The account's machines, phones and relay approval belong to an account, so nothing is
// asked of the cloud and no failure is shown for it.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { until } = await import('./until')
const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

const disposers: Array<() => void> = []
// Another file in the same run may leave its toasts recorded.
beforeEach(clearRecordedToasts)
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function machines(props: { authenticated: boolean; hosted: boolean }) {
  const calls: string[] = []
  let signIns = 0
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input) => {
      calls.push(new URL(String(input)).pathname)
      return Response.json({ code: 'unavailable' }, { status: 503 })
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(
    render(
      () => (
        <AgentHqQueryProvider>
          <WorkspaceSettingsPanel
            section="machines"
            accountAuthenticated={props.authenticated}
            accountLabel="Ada"
            hosted={props.hosted}
            agents={[]}
            busy={false}
            client={client}
            services={{ app: { name: 'ADEA', platform: 'desktop', version: '1.0.0' } } as never}
            onClose={() => {}}
            onSelectSection={() => {}}
            onOpenAgents={() => {}}
            onSignIn={() => {
              signIns += 1
            }}
            onSignOut={() => {}}
            workspace={{ id: 'home', name: 'Home' } as never}
          />
        </AgentHqQueryProvider>
      ),
      root
    )
  )
  return { calls, root, signIns: () => signIns, text: () => root.textContent ?? '' }
}

test.each([
  { state: 'signed out', authenticated: false },
  { state: 'signed in while the cloud is out of reach', authenticated: true },
])('Your machines asks the cloud nothing on this computer’s own Home, $state', async (row) => {
  const page = machines({ authenticated: row.authenticated, hosted: false })
  await until(() => page.text().includes('Your machines'), 'the machines table', 5_000)
  expect(page.text()).not.toContain('Couldn’t load hosts')
  expect(page.text()).not.toContain('Relay approval')
  expect(page.calls).toEqual([])
  expect(recordedTitles()).toEqual([])
})

test('Your machines offers the sign-in that phones and account machines need', async () => {
  const page = machines({ authenticated: false, hosted: false })
  // Add machine › Adea Connect scrolls to this section.
  await until(() => page.root.querySelector('#machines-paired') !== null, 'the section', 5_000)
  const section = page.root.querySelector('#machines-paired')!
  expect(section.textContent).toContain('Sign in to reach this computer from them.')
  section.querySelector('button')!.click()
  expect(page.signIns()).toBe(1)
})

test('Your machines still reads the account’s machines in a signed-in workspace', async () => {
  const page = machines({ authenticated: true, hosted: true })
  await until(
    () => page.calls.some((path) => path.endsWith('/runtime-nodes')),
    'the account machines read',
    5_000
  )
  expect(page.root.querySelector('#machines-paired')?.textContent ?? '').not.toContain('Sign in')
})

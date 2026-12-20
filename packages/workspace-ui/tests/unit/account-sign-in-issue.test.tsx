import { afterAll, expect, test } from 'bun:test'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function accountRow(props: { authenticated: boolean; issue?: string }) {
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => Response.json({ code: 'unavailable' }, { status: 503 }),
  })
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AgentHqQueryProvider>
        <WorkspaceSettingsPanel
          section="account"
          accountAuthenticated={props.authenticated}
          accountLabel="Ada"
          {...(props.issue ? { accountIssue: props.issue } : {})}
          agents={[]}
          busy={false}
          client={client}
          onClose={() => {}}
          onSelectSection={() => {}}
          onOpenAgents={() => {}}
          onSignIn={() => {}}
          onSignOut={() => {}}
          workspace={{ id: 'local-home', name: 'Home' } as never}
        />
      </AgentHqQueryProvider>
    ),
    root
  )
  const text = root.textContent ?? ''
  dispose()
  root.remove()
  return text
}

test('Settings › Account says why the last sign-in did not finish while signed out', () => {
  const issue = 'ADEA’s server didn’t finish signing you in. Sign in again.'
  const text = accountRow({ authenticated: false, issue })
  expect(text).toContain('Guest workspace')
  expect(text).toContain(issue)
  expect(text).not.toContain('Sign in to keep this workspace across devices.')
  expect(accountRow({ authenticated: false })).toContain(
    'Sign in to keep this workspace across devices.'
  )
  // Signed in, the issue is history: the row says the workspace is saved.
  expect(accountRow({ authenticated: true, issue })).toContain('Saved to your account.')
})
